import type { Frame, Unsubscribe } from '@botdesk/shared';

export interface FrameSink {
  /** Frames per second this viewer wants (the shared upstream runs at the highest of all viewers). */
  fps: number;
  quality: number;
  send(frame: Frame): void;
}

interface ViewerState {
  sink: FrameSink;
  lastSentAt: number;
  pending?: Frame;
  timer?: ReturnType<typeof setTimeout>;
}

export type FrameSource = (
  onFrame: (frame: Frame) => void,
  options: { fps: number; quality: number },
) => Unsubscribe;

/**
 * One upstream frame subscription per screen, shared by every viewer. Each viewer is throttled to its own frame rate with
 * a trailing frame (so a slow viewer never sticks on a stale picture), and the upstream is re-subscribed only when the
 * highest requested fps / quality changes.
 */
export class FrameFanout {
  readonly #viewers = new Set<ViewerState>();
  #upstream: Unsubscribe | undefined;
  #params = { fps: 0, quality: 0 };

  constructor(
    private readonly source: FrameSource,
    private readonly now: () => number = Date.now,
  ) {}

  get viewerCount(): number {
    return this.#viewers.size;
  }

  /** True while an upstream subscription exists. */
  get active(): boolean {
    return this.#upstream !== undefined;
  }

  add(sink: FrameSink): () => void {
    const state: ViewerState = { sink, lastSentAt: 0 };
    this.#viewers.add(state);
    this.#sync();
    return () => this.#remove(state);
  }

  /** Call after changing `sink.fps` / `sink.quality`. */
  refresh(): void {
    this.#sync();
  }

  close(): void {
    for (const viewer of this.#viewers) if (viewer.timer) clearTimeout(viewer.timer);
    this.#viewers.clear();
    this.#sync();
  }

  #remove(state: ViewerState): void {
    if (!this.#viewers.delete(state)) return;
    if (state.timer) clearTimeout(state.timer);
    state.pending = undefined;
    this.#sync();
  }

  #sync(): void {
    if (this.#viewers.size === 0) {
      this.#upstream?.();
      this.#upstream = undefined;
      this.#params = { fps: 0, quality: 0 };
      return;
    }
    const fps = Math.max(...[...this.#viewers].map((v) => v.sink.fps));
    const quality = Math.max(...[...this.#viewers].map((v) => v.sink.quality));
    if (this.#upstream && fps === this.#params.fps && quality === this.#params.quality) return;
    const previous = this.#upstream;
    this.#params = { fps, quality };
    // Subscribe first so the picture never goes blank while the parameters change.
    this.#upstream = this.source((frame) => this.#deliver(frame), { fps, quality });
    previous?.();
  }

  #deliver(frame: Frame): void {
    const now = this.now();
    for (const viewer of [...this.#viewers]) {
      const interval = 1000 / Math.max(1, viewer.sink.fps);
      const wait = viewer.lastSentAt + interval - now;
      if (wait <= 0) {
        if (viewer.timer) {
          clearTimeout(viewer.timer);
          viewer.timer = undefined;
        }
        viewer.pending = undefined;
        this.#send(viewer, frame, now);
        continue;
      }
      viewer.pending = frame;
      if (!viewer.timer) {
        viewer.timer = setTimeout(() => {
          viewer.timer = undefined;
          const pending = viewer.pending;
          viewer.pending = undefined;
          if (pending && this.#viewers.has(viewer)) this.#send(viewer, pending, this.now());
        }, wait);
        viewer.timer.unref?.();
      }
    }
  }

  #send(viewer: ViewerState, frame: Frame, at: number): void {
    viewer.lastSentAt = at;
    try {
      viewer.sink.send(frame);
    } catch {
      // A failing viewer must not break streaming for the others.
    }
  }
}
