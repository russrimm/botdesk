/**
 * Live view by polling. One loop per screen serves every subscriber at the highest requested rate; frames are captured one
 * after another (never overlapping), so a slow service lowers the rate instead of piling up requests.
 */
import type { Frame, Unsubscribe } from '@botdesk/shared';

export function resolveFps(requested: number | undefined, defaultFps: number, maxFps: number): number {
  const wanted = typeof requested === 'number' && Number.isFinite(requested) && requested > 0 ? requested : defaultFps;
  return Math.min(maxFps, Math.max(0.1, wanted));
}

export interface FrameFeedOptions {
  /** Captures one frame. May return undefined when nothing can be captured right now. */
  capture(): Promise<Frame | undefined>;
  /** False once the screen is gone: the loop ends. */
  alive(): boolean;
  defaultFps: number;
  maxFps: number;
  onError?(error: unknown): void;
}

interface Subscriber {
  onFrame(frame: Frame): void;
  fps: number;
}

export class FrameFeed {
  private readonly subscribers = new Map<symbol, Subscriber>();
  private looping = false;
  private disposed = false;
  private wake: (() => void) | undefined;

  constructor(private readonly options: FrameFeedOptions) {}

  /** Whether a loop is running for at least one subscriber. */
  get active(): boolean {
    return this.looping && this.subscribers.size > 0;
  }

  subscribe(onFrame: (frame: Frame) => void, requestedFps?: number): Unsubscribe {
    if (this.disposed) return () => undefined;
    const id = Symbol('frame-subscriber');
    this.subscribers.set(id, { onFrame, fps: resolveFps(requestedFps, this.options.defaultFps, this.options.maxFps) });
    this.ensureLoop();
    return () => {
      this.subscribers.delete(id);
      if (this.subscribers.size === 0) this.wake?.();
    };
  }

  dispose(): void {
    this.disposed = true;
    this.subscribers.clear();
    this.wake?.();
  }

  private ensureLoop(): void {
    if (this.looping || this.disposed) return;
    this.looping = true;
    void this.run().finally(() => {
      this.looping = false;
      if (!this.disposed && this.subscribers.size > 0 && this.options.alive()) this.ensureLoop();
    });
  }

  private async run(): Promise<void> {
    let failures = 0;
    while (!this.disposed && this.subscribers.size > 0 && this.options.alive()) {
      const started = Date.now();
      try {
        const frame = await this.options.capture();
        failures = 0;
        if (frame) {
          for (const subscriber of [...this.subscribers.values()]) {
            try {
              subscriber.onFrame(frame);
            } catch {
              /* a faulty subscriber must not stop the feed */
            }
          }
        }
      } catch (error) {
        failures += 1;
        this.options.onError?.(error);
      }
      let fps = 0;
      for (const subscriber of this.subscribers.values()) fps = Math.max(fps, subscriber.fps);
      if (fps === 0) break;
      const interval = Math.max(0, 1000 / fps - (Date.now() - started));
      await this.pause(failures > 0 ? Math.max(interval, Math.min(10_000, 1000 * failures)) : interval);
    }
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      timer.unref?.();
      this.wake = done;
      function done(): void {
        clearTimeout(timer);
        resolve();
      }
    });
  }
}
