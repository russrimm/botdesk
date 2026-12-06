import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sniffImageMime, toFrameCoords } from './geometry';
import { TouchGestures, type GestureEvent } from './gestures';

describe('toFrameCoords', () => {
  const rect = { left: 100, top: 50, width: 400, height: 250 };
  const frame = { width: 800, height: 500 };

  it('scales client coordinates from the displayed rect to frame pixels', () => {
    expect(toFrameCoords({ x: 300, y: 175 }, rect, frame)).toEqual({ x: 400, y: 250 });
    expect(toFrameCoords({ x: 100, y: 50 }, rect, frame)).toEqual({ x: 0, y: 0 });
    expect(toFrameCoords({ x: 101, y: 51 }, rect, frame)).toEqual({ x: 2, y: 2 });
  });

  it('handles frames that are smaller than the displayed rect', () => {
    expect(toFrameCoords({ x: 300, y: 175 }, rect, { width: 200, height: 125 })).toEqual({ x: 100, y: 62 });
  });

  it('clamps points outside the rect to the frame edges', () => {
    expect(toFrameCoords({ x: 500, y: 300 }, rect, frame)).toEqual({ x: 799, y: 499 });
    expect(toFrameCoords({ x: 0, y: 0 }, rect, frame)).toEqual({ x: 0, y: 0 });
    expect(toFrameCoords({ x: 9999, y: -50 }, rect, frame)).toEqual({ x: 799, y: 0 });
  });

  it('can reject points outside the rect instead of clamping', () => {
    expect(toFrameCoords({ x: 50, y: 100 }, rect, frame, false)).toBeNull();
    expect(toFrameCoords({ x: 300, y: 100 }, rect, frame, false)).toEqual({ x: 400, y: 100 });
  });

  it('returns null for degenerate geometry', () => {
    expect(toFrameCoords({ x: 1, y: 1 }, { ...rect, width: 0 }, frame)).toBeNull();
    expect(toFrameCoords({ x: 1, y: 1 }, rect, { width: 0, height: 500 })).toBeNull();
  });
});

describe('sniffImageMime', () => {
  it('detects PNG by signature and defaults to JPEG', () => {
    expect(sniffImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe('image/png');
    expect(sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniffImageMime(new Uint8Array([]))).toBe('image/jpeg');
  });
});

describe('TouchGestures', () => {
  let events: GestureEvent[];
  let gestures: TouchGestures;

  beforeEach(() => {
    vi.useFakeTimers();
    events = [];
    gestures = new TouchGestures((e) => events.push(e));
  });
  afterEach(() => {
    gestures.cancel();
    vi.useRealTimers();
  });

  it('a quick touch is a tap at the touch point', () => {
    gestures.touchStart([{ x: 10, y: 20 }]);
    gestures.touchEnd(0);
    expect(events).toEqual([{ type: 'tap', at: { x: 10, y: 20 } }]);
  });

  it('a small wobble is still a tap, a big move is not', () => {
    gestures.touchStart([{ x: 10, y: 20 }]);
    gestures.touchMove([{ x: 14, y: 23 }]);
    gestures.touchEnd(0);
    expect(events).toHaveLength(1);
    gestures.touchStart([{ x: 10, y: 20 }]);
    gestures.touchMove([{ x: 60, y: 20 }]);
    gestures.touchEnd(0);
    expect(events).toHaveLength(1);
  });

  it('holding still turns into a long-press (right click) and suppresses the tap', () => {
    gestures.touchStart([{ x: 5, y: 6 }]);
    vi.advanceTimersByTime(549);
    expect(events).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(events).toEqual([{ type: 'longpress', at: { x: 5, y: 6 } }]);
    gestures.touchEnd(0);
    expect(events).toHaveLength(1);
  });

  it('moving before the timer cancels the long-press', () => {
    gestures.touchStart([{ x: 5, y: 6 }]);
    gestures.touchMove([{ x: 50, y: 60 }]);
    vi.advanceTimersByTime(2000);
    expect(events).toEqual([]);
  });

  it('two fingers scroll by the centroid movement and never tap', () => {
    gestures.touchStart([{ x: 100, y: 100 }]);
    gestures.touchStart([{ x: 100, y: 100 }, { x: 200, y: 100 }]);
    gestures.touchMove([{ x: 100, y: 70 }, { x: 200, y: 70 }]);
    gestures.touchMove([{ x: 110, y: 60 }, { x: 210, y: 60 }]);
    expect(events).toEqual([
      { type: 'scroll', at: { x: 150, y: 70 }, dx: 0, dy: -30 },
      { type: 'scroll', at: { x: 160, y: 60 }, dx: 10, dy: -10 },
    ]);
    gestures.touchEnd(1);
    gestures.touchEnd(0);
    expect(events.some((e) => e.type === 'tap')).toBe(false);
    vi.advanceTimersByTime(2000);
    expect(events.some((e) => e.type === 'longpress')).toBe(false);
  });

  it('waits until every finger is up before deciding', () => {
    gestures.touchStart([{ x: 1, y: 1 }]);
    gestures.touchEnd(1);
    expect(events).toEqual([]);
    gestures.touchEnd(0);
    expect(events).toEqual([{ type: 'tap', at: { x: 1, y: 1 } }]);
  });

  it('cancel() drops a pending gesture', () => {
    gestures.touchStart([{ x: 1, y: 1 }]);
    gestures.cancel();
    vi.advanceTimersByTime(2000);
    gestures.touchEnd(0);
    expect(events).toEqual([]);
  });
});
