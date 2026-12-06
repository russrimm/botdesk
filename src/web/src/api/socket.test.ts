// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerEvent } from '@botdesk/shared';
import { fakeWebSocketImpl } from '../../test/fakeSocket';
import { createRealtime, parseServerEvent } from './realtime';
import { createScreenSocket } from './screenSocket';
import { backoffDelay, createReconnectingSocket, wsUrl, type SocketStatus } from './socket';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('backoffDelay', () => {
  it('doubles from the base and caps at the maximum', () => {
    const mid = () => 0.5;
    expect([0, 1, 2, 3].map((n) => backoffDelay(n, {}, mid))).toEqual([500, 1000, 2000, 4000]);
    expect(backoffDelay(20, {}, mid)).toBe(15_000);
    expect(backoffDelay(3, { baseMs: 100, factor: 3, maxMs: 1000 }, mid)).toBe(1000);
  });

  it('spreads delays by the jitter fraction', () => {
    expect(backoffDelay(0, { jitter: 0.25 }, () => 0)).toBe(375);
    expect(backoffDelay(0, { jitter: 0.25 }, () => 1)).toBe(625);
    expect(backoffDelay(0, { jitter: 0 }, () => 0.9)).toBe(500);
  });
});

describe('wsUrl', () => {
  it('follows the page protocol', () => {
    expect(wsUrl('/ws', { protocol: 'https:', host: 'hub.example.com' })).toBe('wss://hub.example.com/ws');
    expect(wsUrl('/ws', { protocol: 'http:', host: 'localhost:5173' })).toBe('ws://localhost:5173/ws');
  });
});

describe('createReconnectingSocket', () => {
  const setup = (extra: Partial<Parameters<typeof createReconnectingSocket>[0]> = {}) => {
    const fake = fakeWebSocketImpl();
    const statuses: SocketStatus[] = [];
    const messages: unknown[] = [];
    const opens: boolean[] = [];
    const socket = createReconnectingSocket({
      url: () => 'ws://hub/test',
      WebSocketImpl: fake.Impl,
      random: () => 0.5,
      onStatus: (s) => statuses.push(s),
      onMessage: (m) => messages.push(m),
      onOpen: ({ reconnect }) => opens.push(reconnect),
      ...extra,
    });
    return { ...fake, socket, statuses, messages, opens };
  };

  it('connects once, reports status, and refuses to send before it is open', () => {
    const t = setup();
    expect(t.socket.send('early')).toBe(false);
    t.socket.connect();
    t.socket.connect();
    expect(t.sockets).toHaveLength(1);
    expect(t.last().url).toBe('ws://hub/test');
    expect(t.statuses).toEqual(['connecting']);
    expect(t.socket.send('still early')).toBe(false);
    t.last().serverOpen();
    expect(t.statuses).toEqual(['connecting', 'open']);
    expect(t.opens).toEqual([false]);
    expect(t.socket.send('hello')).toBe(true);
    expect(t.last().sent).toEqual(['hello']);
  });

  it('reconnects with backoff after a drop and tells the caller it is a reconnect', () => {
    const t = setup();
    t.socket.connect();
    t.last().serverOpen();
    t.last().serverClose();
    expect(t.socket.status).toBe('reconnecting');
    expect(t.sockets).toHaveLength(1);
    vi.advanceTimersByTime(499);
    expect(t.sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(t.sockets).toHaveLength(2);
    // Fails to connect: the next delay doubles.
    t.last().serverClose();
    vi.advanceTimersByTime(999);
    expect(t.sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(t.sockets).toHaveLength(3);
    t.last().serverOpen();
    expect(t.opens).toEqual([false, true]);
    expect(t.socket.status).toBe('open');
    // A successful open resets the backoff.
    t.last().serverClose();
    vi.advanceTimersByTime(500);
    expect(t.sockets).toHaveLength(4);
  });

  it('does not reconnect after close()', () => {
    const t = setup();
    t.socket.connect();
    const first = t.last();
    first.serverOpen();
    t.socket.close();
    expect(first.closeArgs?.[0]).toBe(1000);
    expect(t.socket.status).toBe('closed');
    first.serverClose();
    vi.advanceTimersByTime(60_000);
    expect(t.sockets).toHaveLength(1);
  });

  it('cancels a pending retry on close()', () => {
    const t = setup();
    t.socket.connect();
    t.last().serverClose();
    t.socket.close();
    vi.advanceTimersByTime(60_000);
    expect(t.sockets).toHaveLength(1);
  });

  it('sends heartbeats only while open and stops when closed', () => {
    const t = setup({ heartbeatMs: 1000, heartbeatMessage: '{"type":"ping"}' });
    t.socket.connect();
    vi.advanceTimersByTime(5000);
    expect(t.last().sent).toEqual([]);
    t.last().serverOpen();
    vi.advanceTimersByTime(2500);
    expect(t.last().sent).toEqual(['{"type":"ping"}', '{"type":"ping"}']);
    const first = t.last();
    first.serverClose();
    vi.advanceTimersByTime(400);
    expect(first.sent).toHaveLength(2);
  });

  it('retries when the WebSocket constructor throws', () => {
    let attempts = 0;
    const socket = createReconnectingSocket({
      url: 'ws://hub/x',
      WebSocketImpl: class {
        constructor() {
          attempts += 1;
          throw new Error('blocked');
        }
      } as never,
      random: () => 0.5,
      onMessage: () => undefined,
    });
    socket.connect();
    expect(attempts).toBe(1);
    vi.advanceTimersByTime(500);
    expect(attempts).toBe(2);
    socket.close();
  });

  it('passes strings and binary payloads through, converting typed-array views', () => {
    const t = setup({ binaryType: 'arraybuffer' });
    t.socket.connect();
    expect(t.last().binaryType).toBe('arraybuffer');
    t.last().serverOpen();
    t.last().serverMessage('text');
    const buffer = new Uint8Array([1, 2, 3, 4]).buffer;
    t.last().serverMessage(buffer);
    t.last().serverMessage(new Uint8Array([9, 8, 7, 6]).subarray(1, 3));
    t.last().serverMessage(42);
    expect(t.messages[0]).toBe('text');
    expect(t.messages[1]).toBe(buffer);
    expect(Array.from(new Uint8Array(t.messages[2] as ArrayBuffer))).toEqual([8, 7]);
    expect(t.messages).toHaveLength(3);
  });

  it('ignores events from a replaced socket', () => {
    const t = setup();
    t.socket.connect();
    const stale = t.last();
    stale.serverOpen();
    stale.serverClose();
    vi.advanceTimersByTime(500);
    t.last().serverOpen();
    stale.serverMessage('late');
    expect(t.messages).toEqual([]);
  });
});

describe('parseServerEvent', () => {
  it('accepts objects with a string type and rejects everything else', () => {
    expect(parseServerEvent('{"type":"vault.changed"}')).toEqual({ type: 'vault.changed' });
    expect(parseServerEvent('not json')).toBeNull();
    expect(parseServerEvent('{"nope":1}')).toBeNull();
    expect(parseServerEvent('{"type":3}')).toBeNull();
    expect(parseServerEvent('"text"')).toBeNull();
    expect(parseServerEvent('null')).toBeNull();
  });
});

describe('createRealtime', () => {
  it('dispatches parsed events, drops garbage and binary frames, and pings', () => {
    const fake = fakeWebSocketImpl();
    const events: ServerEvent[] = [];
    const opens: boolean[] = [];
    const realtime = createRealtime({ url: 'ws://hub/ws', WebSocketImpl: fake.Impl, heartbeatMs: 1000, onEvent: (e) => events.push(e), onOpen: ({ reconnect }) => opens.push(reconnect) });
    realtime.start();
    expect(fake.last().url).toBe('ws://hub/ws');
    fake.last().serverOpen();
    fake.last().serverMessage('{"type":"hello","userId":"u","serverTime":"now","devMode":true}');
    fake.last().serverMessage('garbage');
    fake.last().serverMessage(new ArrayBuffer(4));
    fake.last().serverMessage('{"type":"bot.deleted","botId":"b1"}');
    expect(events.map((e) => e.type)).toEqual(['hello', 'bot.deleted']);
    vi.advanceTimersByTime(2000);
    expect(fake.last().sentJson).toEqual([{ type: 'ping' }, { type: 'ping' }]);
    expect(realtime.status).toBe('open');
    fake.last().serverClose();
    vi.advanceTimersByTime(60_000);
    fake.last().serverOpen();
    expect(opens).toEqual([false, true]);
    realtime.stop();
    expect(realtime.status).toBe('closed');
  });

  it('defaults to the page origin', () => {
    const fake = fakeWebSocketImpl();
    const realtime = createRealtime({ WebSocketImpl: fake.Impl, onEvent: () => undefined });
    realtime.start();
    expect(fake.last().url).toBe(`ws://${window.location.host}/ws`);
    realtime.stop();
  });
});

describe('createScreenSocket', () => {
  const setup = (mode?: 'watch' | 'control') => {
    const fake = fakeWebSocketImpl();
    const seen = { frames: [] as ArrayBuffer[], meta: [] as unknown[], control: [] as string[], ended: 0, errors: [] as string[] };
    const socket = createScreenSocket(
      'scr 1',
      {
        onFrame: (f) => seen.frames.push(f),
        onMeta: (m) => seen.meta.push(m),
        onControl: (c) => seen.control.push(c),
        onEnded: () => (seen.ended += 1),
        onError: (m) => seen.errors.push(m),
      },
      { WebSocketImpl: fake.Impl, mode },
    );
    return { ...fake, socket, seen };
  };

  it('connects to the encoded screen path, says hello on open and again after a reconnect', () => {
    const t = setup();
    expect(t.last().url).toBe(`ws://${window.location.host}/ws/screens/scr%201`);
    expect(t.last().binaryType).toBe('arraybuffer');
    t.last().serverOpen();
    expect(t.last().sentJson).toEqual([{ type: 'hello', mode: 'watch', fps: 12, quality: 70 }]);
    t.last().serverClose();
    vi.advanceTimersByTime(60_000);
    t.last().serverOpen();
    expect(t.last().sentJson).toEqual([{ type: 'hello', mode: 'watch', fps: 12, quality: 70 }]);
    expect(t.sockets).toHaveLength(2);
    t.socket.close();
  });

  it('re-sends hello when the mode changes and forwards input', () => {
    const t = setup();
    t.last().serverOpen();
    t.socket.setMode('watch');
    expect(t.last().sentJson).toHaveLength(1);
    t.socket.setMode('control');
    expect(t.last().sentJson[1]).toMatchObject({ type: 'hello', mode: 'control' });
    expect(t.socket.send({ type: 'input', event: { type: 'mouse', action: 'click', x: 1, y: 2 } })).toBe(true);
    expect(t.last().sentJson[2]).toEqual({ type: 'input', event: { type: 'mouse', action: 'click', x: 1, y: 2 } });
    t.socket.close();
  });

  it('routes frames and control messages to the handlers; "ended" closes for good', () => {
    const t = setup('control');
    t.last().serverOpen();
    const frame = new Uint8Array([0xff, 0xd8]).buffer;
    t.last().serverMessage(frame);
    t.last().serverMessage('{"type":"meta","screenId":"scr 1","width":800,"height":500,"controller":"idle","label":"Scout"}');
    t.last().serverMessage('{"type":"control","controller":"human"}');
    t.last().serverMessage('{"type":"error","message":"slow down"}');
    t.last().serverMessage('not json');
    expect(t.seen.frames).toEqual([frame]);
    expect(t.seen.meta).toHaveLength(1);
    expect(t.seen.control).toEqual(['human']);
    expect(t.seen.errors).toEqual(['slow down']);
    t.last().serverMessage('{"type":"ended"}');
    expect(t.seen.ended).toBe(1);
    expect(t.socket.send({ type: 'input', event: { type: 'text', text: 'x' } })).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(t.sockets).toHaveLength(1);
  });
});
