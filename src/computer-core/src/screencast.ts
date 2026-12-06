/**
 * Live view for one screen: CDP `Page.startScreencast` frames, throttled per subscriber, with an immediate
 * first frame and a trailing-edge throttle so a viewer never sticks on a stale frame after a burst of changes.
 * The screencast stops when the last subscriber leaves.
 */
import type { BrowserContext, CDPSession, Page } from 'playwright';
import type { Frame, Unsubscribe } from '@botdesk/shared';

export interface FrameOptions {
  fps?: number;
  quality?: number;
}

export interface ScreenFeedDeps {
  screenId: string;
  context: BrowserContext;
  /** The page whose pixels are streamed (the screen's active tab). */
  getPage(): Page | undefined;
  size(): { width: number; height: number };
  nextSeq(): number;
}

interface Subscriber {
  onFrame: (frame: Frame) => void;
  intervalMs: number;
  quality: number;
  lastEmitAt: number;
  pending?: Frame;
  timer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_FPS = 5;
const DEFAULT_QUALITY = 60;

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

export class ScreenFeed {
  private readonly subscribers = new Set<Subscriber>();
  private session: CDPSession | undefined;
  private sessionPage: Page | undefined;
  private streamQuality = 0;
  private starting: Promise<void> | undefined;
  private disposed = false;

  constructor(private readonly deps: ScreenFeedDeps) {}

  get active(): boolean {
    return this.subscribers.size > 0;
  }

  subscribe(onFrame: (frame: Frame) => void, options: FrameOptions = {}): Unsubscribe {
    const fps = clamp(Math.round(options.fps ?? DEFAULT_FPS), 1, 30);
    const subscriber: Subscriber = {
      onFrame,
      intervalMs: 1000 / fps,
      quality: clamp(Math.round(options.quality ?? DEFAULT_QUALITY), 1, 100),
      lastEmitAt: 0,
    };
    this.subscribers.add(subscriber);
    void this.ensureStreaming().catch(() => undefined);
    void this.emitSnapshot(subscriber);
    return () => {
      if (!this.subscribers.delete(subscriber)) return;
      if (subscriber.timer) clearTimeout(subscriber.timer);
      subscriber.pending = undefined;
      if (this.subscribers.size === 0) void this.stopStreaming();
    };
  }

  /** The screen's active tab changed: stream the new page and refresh every viewer right away. */
  async retarget(): Promise<void> {
    if (this.subscribers.size === 0) return;
    await this.stopStreaming(true);
    await this.ensureStreaming().catch(() => undefined);
    await Promise.all([...this.subscribers].map((s) => this.emitSnapshot(s)));
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const s of this.subscribers) if (s.timer) clearTimeout(s.timer);
    this.subscribers.clear();
    await this.stopStreaming();
  }

  private buildFrame(data: Uint8Array): Frame {
    const { width, height } = this.deps.size();
    return {
      screenId: this.deps.screenId,
      mime: 'image/jpeg',
      data,
      width,
      height,
      ts: Date.now(),
      seq: this.deps.nextSeq(),
    };
  }

  private async emitSnapshot(subscriber: Subscriber): Promise<void> {
    const page = this.deps.getPage();
    if (!page) return;
    try {
      const png = await page.screenshot({ type: 'jpeg', quality: subscriber.quality, caret: 'initial' });
      if (!this.subscribers.has(subscriber)) return;
      this.deliver(subscriber, this.buildFrame(new Uint8Array(png)), true);
    } catch {
      /* the page closed or is navigating; the screencast will deliver the next frame */
    }
  }

  private deliver(subscriber: Subscriber, frame: Frame, force = false): void {
    const now = Date.now();
    const wait = subscriber.lastEmitAt + subscriber.intervalMs - now;
    if (force || wait <= 0) {
      if (subscriber.timer) {
        clearTimeout(subscriber.timer);
        subscriber.timer = undefined;
      }
      subscriber.pending = undefined;
      subscriber.lastEmitAt = now;
      this.safeCall(subscriber, frame);
      return;
    }
    subscriber.pending = frame;
    if (!subscriber.timer) {
      subscriber.timer = setTimeout(() => {
        subscriber.timer = undefined;
        const pending = subscriber.pending;
        subscriber.pending = undefined;
        if (pending && this.subscribers.has(subscriber)) {
          subscriber.lastEmitAt = Date.now();
          this.safeCall(subscriber, pending);
        }
      }, wait);
      subscriber.timer.unref?.();
    }
  }

  private safeCall(subscriber: Subscriber, frame: Frame): void {
    try {
      subscriber.onFrame(frame);
    } catch {
      /* a faulty viewer must not break streaming for the others */
    }
  }

  private async ensureStreaming(): Promise<void> {
    if (this.disposed || this.subscribers.size === 0) return;
    const wanted = Math.max(...[...this.subscribers].map((s) => s.quality));
    const page = this.deps.getPage();
    if (!page) return;
    if (this.session && this.sessionPage === page && this.streamQuality >= wanted) return;
    if (this.starting) {
      await this.starting;
      return this.ensureStreaming();
    }
    this.starting = this.startStreaming(page, wanted).finally(() => {
      this.starting = undefined;
    });
    await this.starting;
  }

  private async startStreaming(page: Page, quality: number): Promise<void> {
    await this.stopStreaming(true);
    const { width, height } = this.deps.size();
    const session = await this.deps.context.newCDPSession(page);
    session.on('Page.screencastFrame', (event) => {
      void session.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined);
      if (this.subscribers.size === 0 || this.session !== session) return;
      const frame = this.buildFrame(new Uint8Array(Buffer.from(event.data, 'base64')));
      for (const subscriber of this.subscribers) this.deliver(subscriber, frame);
    });
    this.session = session;
    this.sessionPage = page;
    this.streamQuality = quality;
    try {
      await session.send('Page.startScreencast', { format: 'jpeg', quality, maxWidth: width, maxHeight: height, everyNthFrame: 1 });
    } catch (error) {
      this.session = undefined;
      this.sessionPage = undefined;
      throw error;
    }
  }

  /** Stops the screencast. Unless `force`, does nothing when somebody subscribed again in the meantime. */
  private async stopStreaming(force = false): Promise<void> {
    if (!force && this.subscribers.size > 0) return;
    const session = this.session;
    this.session = undefined;
    this.sessionPage = undefined;
    this.streamQuality = 0;
    if (!session) return;
    await session.send('Page.stopScreencast').catch(() => undefined);
    await session.detach().catch(() => undefined);
  }
}
