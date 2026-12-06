import type { Point } from './geometry';

export type GestureEvent =
  | { type: 'tap'; at: Point }
  | { type: 'longpress'; at: Point }
  /** Two-finger drag: `dx`/`dy` are the finger movement since the last event (content follows the fingers). */
  | { type: 'scroll'; at: Point; dx: number; dy: number };

export interface GestureOptions {
  longPressMs?: number;
  /** Movement (px) that turns a tap into a drag. */
  slop?: number;
}

const centroid = (points: Point[]): Point => ({
  x: points.reduce((sum, p) => sum + p.x, 0) / points.length,
  y: points.reduce((sum, p) => sum + p.y, 0) / points.length,
});

/**
 * Touch gestures for the computer viewer: tap = click, long-press = right click, two-finger drag = scroll.
 * Pure state machine fed with the current touch points; timers come from the globals (fake-timer friendly).
 */
export class TouchGestures {
  private start: Point | null = null;
  private fired = false;
  private moved = false;
  private multi = false;
  private last: Point | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly longPressMs: number;
  private readonly slop: number;

  constructor(
    private readonly emit: (event: GestureEvent) => void,
    options: GestureOptions = {},
  ) {
    this.longPressMs = options.longPressMs ?? 550;
    this.slop = options.slop ?? 10;
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  touchStart(points: Point[]): void {
    if (points.length >= 2) {
      this.clearTimer();
      this.multi = true;
      this.last = centroid(points);
      return;
    }
    const first = points[0];
    if (!first) return;
    this.multi = false;
    this.fired = false;
    this.moved = false;
    this.start = first;
    this.last = first;
    this.clearTimer();
    this.timer = setTimeout(() => {
      if (!this.moved && !this.multi && this.start) {
        this.fired = true;
        this.emit({ type: 'longpress', at: this.start });
      }
    }, this.longPressMs);
  }

  touchMove(points: Point[]): void {
    if (points.length >= 2) {
      this.multi = true;
      this.clearTimer();
      const now = centroid(points);
      if (this.last) this.emit({ type: 'scroll', at: now, dx: now.x - this.last.x, dy: now.y - this.last.y });
      this.last = now;
      return;
    }
    const p = points[0];
    if (p && this.start && Math.hypot(p.x - this.start.x, p.y - this.start.y) > this.slop) {
      this.moved = true;
      this.clearTimer();
    }
  }

  /** `remaining` = touches still on the screen after this event. */
  touchEnd(remaining: number): void {
    if (remaining > 0) return;
    this.clearTimer();
    if (!this.multi && !this.moved && !this.fired && this.start) this.emit({ type: 'tap', at: this.start });
    this.start = null;
    this.last = null;
    this.multi = false;
  }

  cancel(): void {
    this.clearTimer();
    this.start = null;
    this.last = null;
    this.multi = false;
  }
}
