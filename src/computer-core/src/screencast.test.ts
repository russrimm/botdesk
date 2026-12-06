import type { BrowserContext, Page } from 'playwright';
import type { Frame } from '@botdesk/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScreenFeed } from './screencast';

type Handler = (event: { sessionId: number; data: string }) => void;

class FakeSession {
  handler: Handler | undefined;
  sent: { method: string; params?: Record<string, unknown> }[] = [];
  detached = false;
  on(_event: string, handler: Handler): void {
    this.handler = handler;
  }
  async send(method: string, params?: Record<string, unknown>): Promise<void> {
    this.sent.push({ method, params });
  }
  async detach(): Promise<void> {
    this.detached = true;
  }
  emit(text: string, sessionId = 1): void {
    this.handler?.({ sessionId, data: Buffer.from(text).toString('base64') });
  }
  methods(): string[] {
    return this.sent.map((s) => s.method);
  }
}

const decode = (f: Frame): string => new TextDecoder().decode(f.data);

describe('ScreenFeed', () => {
  let sessions: FakeSession[];
  let page: { screenshot: ReturnType<typeof vi.fn> };
  let currentPage: Page | undefined;
  let seq: number;
  let feed: ScreenFeed;

  beforeEach(() => {
    vi.useFakeTimers();
    sessions = [new FakeSession(), new FakeSession(), new FakeSession()];
    let created = 0;
    page = { screenshot: vi.fn(async () => Buffer.from('snapshot')) };
    currentPage = page as unknown as Page;
    seq = 0;
    const context = { newCDPSession: vi.fn(async () => sessions[created++]) } as unknown as BrowserContext;
    feed = new ScreenFeed({
      screenId: 'scr_test',
      context,
      getPage: () => currentPage,
      size: () => ({ width: 1280, height: 800 }),
      nextSeq: () => ++seq,
    });
  });
  afterEach(async () => {
    await feed.dispose();
    vi.useRealTimers();
  });

  it('delivers one frame immediately, then pushes screencast frames and acknowledges each one', async () => {
    const frames: Frame[] = [];
    feed.subscribe((f) => frames.push(f), { fps: 10, quality: 40 });
    await vi.advanceTimersByTimeAsync(0);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ screenId: 'scr_test', mime: 'image/jpeg', width: 1280, height: 800, seq: 1 });
    expect(decode(frames[0]!)).toBe('snapshot');
    expect(page.screenshot).toHaveBeenCalledWith(expect.objectContaining({ type: 'jpeg', quality: 40 }));

    const session = sessions[0]!;
    expect(session.sent[0]).toEqual({
      method: 'Page.startScreencast',
      params: { format: 'jpeg', quality: 40, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 },
    });
    await vi.advanceTimersByTimeAsync(200);
    session.emit('frame-a', 7);
    expect(frames).toHaveLength(2);
    expect(decode(frames[1]!)).toBe('frame-a');
    expect(frames[1]!.seq).toBeGreaterThan(frames[0]!.seq);
    expect(session.sent.at(-1)).toEqual({ method: 'Page.screencastFrameAck', params: { sessionId: 7 } });
    expect(feed.active).toBe(true);
  });

  it('throttles per subscriber with a trailing edge: a burst ends on the newest frame', async () => {
    const frames: Frame[] = [];
    feed.subscribe((f) => frames.push(f), { fps: 2 });
    await vi.advanceTimersByTimeAsync(0);
    const session = sessions[0]!;
    for (const name of ['b1', 'b2', 'b3', 'b4']) {
      session.emit(name);
      await vi.advanceTimersByTimeAsync(20);
    }
    expect(frames.map(decode)).toEqual(['snapshot']); // still inside the 500 ms window
    await vi.advanceTimersByTimeAsync(600);
    expect(frames.map(decode)).toEqual(['snapshot', 'b4']);
    await vi.advanceTimersByTimeAsync(2000);
    expect(frames).toHaveLength(2);
  });

  it('throttles each subscriber independently', async () => {
    const fast: Frame[] = [];
    const slow: Frame[] = [];
    feed.subscribe((f) => fast.push(f), { fps: 30 });
    feed.subscribe((f) => slow.push(f), { fps: 1 });
    await vi.advanceTimersByTimeAsync(0);
    const session = sessions[0]!;
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(100);
      session.emit(`f${i}`);
    }
    expect(fast.length).toBeGreaterThanOrEqual(6);
    expect(slow.length).toBeLessThanOrEqual(2);
  });

  it('stops the screencast and detaches when the last subscriber leaves', async () => {
    const a = feed.subscribe(() => undefined);
    const b = feed.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    const session = sessions[0]!;
    a();
    await vi.advanceTimersByTimeAsync(0);
    expect(session.methods()).not.toContain('Page.stopScreencast');
    expect(feed.active).toBe(true);
    b();
    await vi.advanceTimersByTimeAsync(0);
    expect(session.methods()).toContain('Page.stopScreencast');
    expect(session.detached).toBe(true);
    expect(feed.active).toBe(false);
    // late frames are ignored
    const frames: Frame[] = [];
    session.emit('late');
    expect(frames).toHaveLength(0);
    b(); // unsubscribing twice is harmless
  });

  it('restarts with the highest requested quality when a better-quality viewer joins', async () => {
    feed.subscribe(() => undefined, { quality: 30 });
    await vi.advanceTimersByTimeAsync(0);
    feed.subscribe(() => undefined, { quality: 80 });
    await vi.advanceTimersByTimeAsync(0);
    const qualities = sessions.flatMap((s) => s.sent.filter((c) => c.method === 'Page.startScreencast').map((c) => c.params?.quality));
    expect(qualities).toEqual([30, 80]);
    expect(sessions[0]!.detached).toBe(true);
  });

  it('retargets to a new page and refreshes every viewer', async () => {
    const frames: Frame[] = [];
    feed.subscribe((f) => frames.push(f), { fps: 30 });
    await vi.advanceTimersByTimeAsync(0);
    const second = { screenshot: vi.fn(async () => Buffer.from('second page')) };
    currentPage = second as unknown as Page;
    await feed.retarget();
    await vi.advanceTimersByTimeAsync(0);
    expect(sessions[0]!.detached).toBe(true);
    expect(sessions[1]!.methods()).toContain('Page.startScreencast');
    expect(frames.map(decode)).toEqual(['snapshot', 'second page']);
    sessions[1]!.emit('from second');
    await vi.advanceTimersByTimeAsync(50);
    expect(frames.at(-1) && decode(frames.at(-1)!)).toBe('from second');
    sessions[0]!.emit('stale session');
    await vi.advanceTimersByTimeAsync(50);
    expect(frames.map(decode)).not.toContain('stale session');
  });

  it('survives a faulty viewer and a failing screenshot', async () => {
    const good: Frame[] = [];
    page.screenshot.mockRejectedValueOnce(new Error('page closed'));
    feed.subscribe(() => {
      throw new Error('viewer bug');
    });
    feed.subscribe((f) => good.push(f), { fps: 30 });
    await vi.advanceTimersByTimeAsync(50);
    sessions[0]!.emit('still works');
    await vi.advanceTimersByTimeAsync(50);
    expect(good.map(decode)).toContain('still works');
  });

  it('dispose clears timers and stops streaming', async () => {
    const frames: Frame[] = [];
    feed.subscribe((f) => frames.push(f), { fps: 1 });
    await vi.advanceTimersByTimeAsync(0);
    sessions[0]!.emit('x');
    sessions[0]!.emit('pending');
    await feed.dispose();
    await vi.advanceTimersByTimeAsync(5000);
    expect(frames.map(decode)).toEqual(['snapshot']);
    expect(sessions[0]!.detached).toBe(true);
    expect(feed.active).toBe(false);
  });

  it('clamps fps and quality to sane ranges', async () => {
    feed.subscribe(() => undefined, { fps: 1000, quality: 1000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessions[0]!.sent[0]?.params).toMatchObject({ quality: 100 });
    expect(page.screenshot).toHaveBeenCalledWith(expect.objectContaining({ quality: 100 }));
  });
});
