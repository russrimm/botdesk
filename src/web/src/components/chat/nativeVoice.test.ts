import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeVoiceController, type NativeVoiceDependencies } from './nativeVoice';
import type { LiveChatEvent } from '../../api/liveChat';

describe('native microphone lifecycle', () => {
  let deps: NativeVoiceDependencies;
  let controller: NativeVoiceController;
  let events: { open(): void; event(e: LiveChatEvent): void; error(m: string): void; closed(): void };
  let sent: object[];
  let stopped: number;
  let closed: number;
  beforeEach(() => {
    vi.useFakeTimers(); sent = []; stopped = 0; closed = 0;
    deps = {
      microphone: async () => ({ stop: () => { stopped++; } }),
      peer: () => ({
        offer: async () => 'offer',
        answer: async () => {},
        close: () => { closed++; },
        closeRemote: () => {},
      }),
      control: (_bot, handlers) => { events = handlers; return { send: (e) => { sent.push(e); }, close: () => { closed++; } }; },
    };
    controller = new NativeVoiceController('bot', deps);
  });
  afterEach(() => { controller.close(); vi.useRealTimers(); });
  async function begin() { void controller.start(); await vi.advanceTimersByTimeAsync(0); events.open(); events.event({ type: 'answer', id: 'voice', sdp: 'answer' }); await vi.advanceTimersByTimeAsync(0); }
  it('starts only on explicit click and sends a single SDP offer with periodic heartbeats', async () => {
    expect(sent).toEqual([]);
    await begin();
    expect(controller.getSnapshot().status).toBe('active');
    expect(sent).toContainEqual({ type: 'start', sdp: 'offer' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent).toContainEqual({ type: 'heartbeat' });
    controller.stop();
    expect(stopped).toBe(1);
    expect(closed).toBe(2);
  });
  it('sends only the chosen persona id with the offer', async () => {
    void controller.start('brainstorm'); await vi.advanceTimersByTimeAsync(0); events.open();
    expect(sent).toContainEqual({ type: 'start', sdp: 'offer', persona: 'brainstorm' });
  });
  it('keeps the call going when the window is hidden, for example after alt-tab', async () => {
    const page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    vi.stubGlobal('document', page);
    await begin();
    page.visibilityState = 'hidden';
    page.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(11_000);
    expect(controller.getSnapshot().status).toBe('active');
    expect(stopped).toBe(0);
    expect(sent.filter((e) => 'type' in e && e.type === 'heartbeat').length).toBeGreaterThanOrEqual(2);
    vi.unstubAllGlobals();
  });
  it('disposes late microphone permission after Stop without opening a peer', async () => {
    let finish!: (value: Awaited<ReturnType<NativeVoiceDependencies['microphone']>>) => void;
    deps.microphone = () => new Promise((resolve) => { finish = resolve; });
    const start = controller.start();
    controller.stop();
    finish({ stop: () => { stopped++; } });
    await start;
    expect(stopped).toBe(1);
    expect(closed).toBe(0);
    expect(controller.getSnapshot().status).toBe('idle');
  });
  it('retains overlapping speaker fragments, and never posts text messages', async () => {
    await begin();
    events.event({ type: 'fragment', fragment: { id: 'a', speaker: 'user', delta: 'Hi', start_ms: 10, end_ms: 50 } });
    events.event({ type: 'fragment', fragment: { id: 'b', speaker: 'assistant', delta: 'Hello', start_ms: 20, end_ms: 60 } });
    expect(controller.getSnapshot().fragments.map((f) => f.speaker)).toEqual(['user', 'assistant']);
    expect(sent.filter((e) => 'type' in e && e.type !== 'start')).toEqual([]);
  });
  it('stops capture on control loss and never reconnects automatically', async () => {
    await begin(); events.closed();
    expect(controller.getSnapshot()).toMatchObject({ status: 'error' });
    expect(stopped).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent.filter((e) => 'type' in e && e.type === 'start')).toHaveLength(1);
  });
  it('bounds stalled offer gathering and stops at five minutes', async () => {
    await begin();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(controller.getSnapshot().status).toBe('idle');
    expect(stopped).toBe(1);
  });
  it('disposes a late SDP answer and reports blocked playback via peer errors', async () => {
    await begin(); events.error('Audio playback blocked.');
    expect(controller.getSnapshot()).toMatchObject({ status: 'error', error: 'Audio playback blocked.' });
    events.event({ type: 'answer', id: 'late', sdp: 'late' });
    expect(controller.getSnapshot().status).toBe('error');
    expect(stopped).toBe(1);
  });
  it('times out stalled setup and disposes the microphone and peer', async () => {
    deps.peer = () => ({
      offer: () => new Promise<string>(() => {}),
      answer: async () => {},
      closeRemote: () => {},
      close: () => { closed++; },
    });
    void controller.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(controller.getSnapshot().status).toBe('connecting');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(controller.getSnapshot()).toMatchObject({ status: 'error' });
    expect(stopped).toBe(1);
    expect(closed).toBe(1);
  });
});
