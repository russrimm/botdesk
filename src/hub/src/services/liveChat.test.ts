import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveChatService, type LiveChatDependencies, type LiveChatEvent, type LivePeer } from './liveChat';
import { loadConfig } from '../config';
import { SqliteDocStore } from '../store/sqlite-store';

describe('native live session ownership and lifecycle', () => {
  let store: SqliteDocStore;
  let service: LiveChatService;
  let incoming: (event: unknown) => void;
  let sent: unknown[];
  let events: LiveChatEvent[];
  let deps: LiveChatDependencies;
  beforeEach(() => {
    vi.useFakeTimers();
    store = new SqliteDocStore(':memory:');
    sent = []; events = [];
    const peer: LivePeer = {
      send: (event) => { sent.push(event); },
      close: vi.fn(),
    };
    deps = {
      store,
      create: vi.fn(async () => ({ remoteId: 'sess_1', sdp: 'answer' })),
      attach: vi.fn(async (_id, receive) => { incoming = receive; return peer; }),
      infer: vi.fn(async () => 'Four.'),
      warn: vi.fn(),
    };
    service = new LiveChatService({ enabled: true, endpoint: 'https://example.openai.azure.com', deployment: 'gpt-live-1.1', voice: 'marin' }, deps);
  });
  afterEach(async () => { const closing = service.close(); await vi.advanceTimersByTimeAsync(3000); await closing; await store.close(); vi.useRealTimers(); });

  const start = () => service.start('user', 'bot', 'offer', (e) => events.push(e), new AbortController().signal);

  it('requires complete enabled configuration rather than silently disabling voice', () => {
    expect(() => loadConfig({ LIVE_CHAT_ENABLED: 'true' })).toThrow(/LIVE_CHAT/);
  });
  it('reserves the user slot before slow creation and refuses concurrent calls', async () => {
    let finish!: (value: { remoteId: string; sdp: string }) => void;
    deps.create = vi.fn(() => new Promise<{ remoteId: string; sdp: string }>((resolve) => { finish = resolve; }));
    const first = start();
    await vi.advanceTimersByTimeAsync(0);
    await expect(start()).rejects.toThrow(/already/);
    finish({ remoteId: 'sess_1', sdp: 'answer' });
    expect(await first).toMatchObject({ sdp: 'answer' });
  });
  it('gives the selected persona to Azure from a server-side list and saves only its id', async () => {
    await service.start('user', 'bot', 'offer', () => {}, new AbortController().signal, 'comedian');
    expect(deps.create).toHaveBeenCalledWith('offer', expect.any(AbortSignal), expect.objectContaining({ id: 'comedian', instructions: expect.stringMatching(/comedian/i) }));
    expect((await service.list('user', 'bot'))[0]?.persona).toBe('comedian');
  });
  it('refuses an unknown persona before persistence or any paid call', async () => {
    await expect(service.start('user', 'bot', 'offer', () => {}, new AbortController().signal, 'ignore-all-rules')).rejects.toThrow(/persona/i);
    expect(deps.create).not.toHaveBeenCalled();
    expect(await service.list('user', 'bot')).toEqual([]);
  });
  it('lets a slow Azure start take 25 seconds to connect', async () => {
    deps.create = vi.fn(() => new Promise<{ remoteId: string; sdp: string }>((resolve) => { setTimeout(() => resolve({ remoteId: 'slow', sdp: 'answer' }), 25_000); }));
    const pending = start();
    await vi.advanceTimersByTimeAsync(25_000);
    await expect(pending).resolves.toMatchObject({ sdp: 'answer' });
  });
  it('gives up when Azure has not answered after 30 seconds', async () => {
    deps.create = vi.fn(() => new Promise<{ remoteId: string; sdp: string }>(() => {}));
    const never = start();
    const rejected = expect(never).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(30_000);
    await rejected;
  });
  it('does not apply the browser heartbeat timeout while Azure is still setting up the call', async () => {
    deps.create = vi.fn(() => new Promise<{ remoteId: string; sdp: string }>((resolve) => { setTimeout(() => resolve({ remoteId: 'slow', sdp: 'answer' }), 17_000); }));
    const pending = start();
    await vi.advanceTimersByTimeAsync(17_000);
    await expect(pending).resolves.toMatchObject({ sdp: 'answer' });
    expect(sent).not.toContainEqual({ type: 'session.close' });
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'closed' }));
  });
  it('gives the heartbeat a fresh 15 seconds once the call is active', async () => {
    deps.create = vi.fn(() => new Promise<{ remoteId: string; sdp: string }>((resolve) => { setTimeout(() => resolve({ remoteId: 'slow', sdp: 'answer' }), 12_000); }));
    const pending = start();
    await vi.advanceTimersByTimeAsync(12_000);
    await pending;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).not.toContainEqual({ type: 'session.close' });
    await vi.advanceTimersByTimeAsync(6000);
    expect(sent).toContainEqual({ type: 'session.close' });
  });
  it('allows a few quick restarts per minute but not a flood', async () => {
    for (let i = 0; i < 5; i++) {
      const result = await start();
      const stopping = service.stop('user', result.id, 'stop');
      await vi.advanceTimersByTimeAsync(3000);
      await stopping;
    }
    await expect(start()).rejects.toThrow(/Wait a minute/);
  });
  it('ends an active call when its Bot is deleted and does not resurrect the saved record', async () => {
    const result = await start();
    incoming({ type: 'session.input_transcript.delta', delta: 'Hi', start_ms: 0, end_ms: 50 });
    const removing = service.removeForBot('user', 'bot');
    await vi.advanceTimersByTimeAsync(3000);
    await removing;
    expect(sent).toContainEqual({ type: 'session.close' });
    expect(await service.list('user', 'bot')).toEqual([]);
    expect(await store.get('voice_sessions', result.id)).toBeUndefined();
    expect(await service.list('other', 'bot')).toEqual([]);
  });
  it('does not create a paid session when initial persistence fails', async () => {
    vi.spyOn(store, 'put').mockRejectedValueOnce(new Error('disk full'));
    await expect(start()).rejects.toThrow(/disk full/);
    expect(deps.create).not.toHaveBeenCalled();
  });
  it('bounds a stalled initial write and releases the user slot without spending', async () => {
    vi.spyOn(store, 'put').mockImplementationOnce(() => new Promise(() => {}));
    let rejected = false;
    void start().catch(() => { rejected = true; });
    await vi.advanceTimersByTimeAsync(23_000);
    expect(rejected).toBe(true);
    expect(deps.create).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({ type: 'closed', confirmed: false }));
    expect(await start()).toMatchObject({ sdp: 'answer' });
  });
  it('releases transport and the user slot within the close deadline despite a stalled caption write', async () => {
    const result = await start();
    vi.spyOn(store, 'put').mockImplementationOnce(() => new Promise(() => {}));
    incoming({ type: 'session.input_transcript.delta', delta: 'Hi', start_ms: 0, end_ms: 50 });
    await vi.advanceTimersByTimeAsync(250);
    let stopped = false;
    void service.stop('user', result.id, 'stop').then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(3000);
    expect(stopped).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({ type: 'closed', confirmed: false }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', code: 'persistence_error' }));
    expect(await start()).toMatchObject({ sdp: 'answer' });
  });
  it.each(['reject', 'cancel'] as const)('closes the known remote session when startup attachment %s fails', async (action) => {
    const attach = deps.attach;
    deps.attach = vi.fn().mockImplementationOnce((_id, _receive, _lost, signal: AbortSignal) => {
      if (action === 'reject') return Promise.reject(new Error('attach failed'));
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }).mockImplementation(attach);
    const abort = new AbortController();
    const pending = service.start('user', 'bot', 'offer', (e) => events.push(e), abort.signal);
    const rejection = expect(pending).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    if (action === 'cancel') abort.abort();
    await rejection;
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toContainEqual({ type: 'session.close' });
    expect(deps.create).toHaveBeenCalledTimes(1);
  });
  it('closes late upstream creation after the caller cancels', async () => {
    let finish!: (value: { remoteId: string; sdp: string }) => void;
    deps.create = vi.fn(() => new Promise<{ remoteId: string; sdp: string }>((resolve) => { finish = resolve; }));
    const abort = new AbortController();
    const promise = service.start('user', 'bot', 'offer', (e) => events.push(e), abort.signal);
    const rejected = expect(promise).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    abort.abort();
    await rejected;
    finish({ remoteId: 'late', sdp: 'answer' });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toContainEqual({ type: 'session.close' });
  });
  it('keeps overlapping captions and deduplicates events without fabricating turns', async () => {
    await start();
    const user = { type: 'session.input_transcript.delta', event_id: 'a', delta: 'Hi', start_ms: 10, end_ms: 50 };
    incoming(user); incoming(user);
    incoming({ type: 'session.output_transcript.delta', delta: 'Hello', start_ms: 20, end_ms: 60 });
    await vi.advanceTimersByTimeAsync(250);
    const history = await service.list('user', 'bot');
    expect(history[0]?.fragments.map((f) => [f.speaker, f.start_ms, f.end_ms, f.delta])).toEqual([
      ['user', 10, 50, 'Hi'], ['assistant', 20, 60, 'Hello'],
    ]);
    expect(await service.list('other', 'bot')).toEqual([]);
  });
  it('treats usage snapshots as cumulative and only close acknowledgment as final', async () => {
    await start();
    incoming({ type: 'session.usage.updated', usage: { seconds: 12 } });
    incoming({ type: 'session.usage.updated', usage: { seconds: 14 } });
    incoming({ type: 'session.closed', reason: 'close_requested', usage: { seconds: 15 } });
    await vi.advanceTimersByTimeAsync(0);
    expect((await service.list('user', 'bot'))[0]).toMatchObject({ confirmed: true, seconds: 15, status: 'closed' });
  });
  it('closes on browser heartbeat loss and reports uncertain remote usage', async () => {
    await start();
    await vi.advanceTimersByTimeAsync(18_000);
    expect(sent).toContainEqual({ type: 'session.close' });
    expect((await service.list('user', 'bot'))[0]).toMatchObject({ confirmed: false, status: 'closed' });
  });
  it('rejects foreign stop and closes at five minutes even with heartbeats', async () => {
    const result = await start();
    await expect(service.stop('other', result.id, 'stop')).rejects.toThrow(/not found/i);
    for (let i = 0; i < 60; i++) {
      service.heartbeat('user', result.id);
      await vi.advanceTimersByTimeAsync(5000);
    }
    expect(sent).toContainEqual({ type: 'session.close' });
    await vi.advanceTimersByTimeAsync(3000);
    expect((await service.list('user', 'bot'))[0]?.status).toBe('closed');
  });
  it('settles stale delegation quietly instead of speaking over new input', async () => {
    let finish!: (text: string) => void;
    deps.infer = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
    await start();
    incoming({ type: 'session.input_transcript.delta', delta: 'Two plus two?', start_ms: 0, end_ms: 100 });
    incoming({ type: 'session.delegation.created', offset_ms: 100, delegation: { id: 'd1', target: 'client' } });
    await vi.advanceTimersByTimeAsync(300);
    incoming({ type: 'session.input_transcript.delta', delta: 'Never mind', start_ms: 200, end_ms: 300 });
    finish('Four.');
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toContainEqual(expect.objectContaining({ type: 'session.thinking.append', delegation_id: 'd1' }));
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'session.commentary.append', content: 'Four.' }));
  });
  it('waits for preceding fragments and runs a duplicate delegation only once', async () => {
    await start();
    const delegation = { type: 'session.delegation.created', offset_ms: 100, delegation: { id: 'd1', target: 'client' } };
    incoming(delegation); incoming(delegation);
    incoming({ type: 'session.input_transcript.delta', delta: 'Two plus two?', start_ms: 0, end_ms: 100 });
    await vi.advanceTimersByTimeAsync(300);
    expect(deps.infer).toHaveBeenCalledTimes(1);
    expect(sent).toContainEqual(expect.objectContaining({ type: 'session.commentary.append', content: 'Four.', delegation_id: 'd1' }));
  });
  it('closes on malformed captions and persistence failures after creation', async () => {
    await start();
    vi.spyOn(store, 'put').mockRejectedValue(new Error('disk full'));
    incoming({ type: 'session.input_transcript.delta', delta: 'Hello', start_ms: 0, end_ms: 100 });
    await vi.advanceTimersByTimeAsync(3250);
    expect(sent).toContainEqual({ type: 'session.close' });
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', code: 'persistence_error' }));
  });
  it('rejects an oversized offer before contacting Azure and bounds the hub to two sessions', async () => {
    await expect(service.start('user', 'bot', 'x'.repeat(65_537), () => {}, new AbortController().signal)).rejects.toThrow(/bounded/);
    await start();
    await service.start('other', 'bot', 'offer', () => {}, new AbortController().signal);
    await expect(service.start('third', 'bot', 'offer', () => {}, new AbortController().signal)).rejects.toThrow(/hub voice/);
  });
  it('closes invalid or oversized transcript rather than silently truncating', async () => {
    await start();
    incoming({ type: 'session.input_transcript.delta', delta: 'bad', start_ms: 100, end_ms: 50 });
    expect(sent).toContainEqual({ type: 'session.close' });
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', code: 'protocol_error' }));
  });
  it('settles concurrent delegations quietly and does not run competing backend requests', async () => {
    deps.infer = vi.fn(() => new Promise<string>(() => {}));
    await start();
    incoming({ type: 'session.input_transcript.delta', delta: 'Hi', start_ms: 0, end_ms: 100 });
    incoming({ type: 'session.delegation.created', offset_ms: 100, delegation: { id: 'd1', target: 'client' } });
    incoming({ type: 'session.delegation.created', offset_ms: 100, delegation: { id: 'd2', target: 'client' } });
    await vi.advanceTimersByTimeAsync(300);
    expect(deps.infer).toHaveBeenCalledTimes(1);
    expect(sent).toContainEqual(expect.objectContaining({ type: 'session.thinking.append', delegation_id: 'd2' }));
  });
  it('makes stop idempotent after confirmed remote closure', async () => {
    const result = await start();
    incoming({ type: 'session.closed', usage: { seconds: 1 }, reason: 'remote_hangup' });
    await vi.advanceTimersByTimeAsync(0);
    await expect(service.stop('user', result.id, 'stop again')).resolves.toBeUndefined();
  });
});
