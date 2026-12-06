/**
 * The `desktop` screen drives the whole X display through a `DesktopDriver`: `XdotoolDriver` on a real Linux desktop,
 * `FakeDesktopDriver` in tests. The driver only knows primitive input and capture; semantics (queueing, exclusivity,
 * controller handling, settling) live in `DesktopScreen`.
 */
export type DesktopButton = 'left' | 'middle' | 'right' | 'back' | 'forward';

export interface DesktopImage {
  data: Uint8Array;
  mime: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
}

export interface CaptureOptions {
  format: 'png' | 'jpeg';
  /** 1..100, jpeg only. */
  quality: number;
}

export interface DesktopDriver {
  /** For status output: `xdotool`, `fake`. */
  readonly name: string;
  /** Resolves when the display answers; rejects otherwise. */
  ping(): Promise<void>;
  displaySize(): Promise<{ width: number; height: number }>;
  capture(options: CaptureOptions): Promise<DesktopImage>;
  moveMouse(x: number, y: number): Promise<void>;
  mouseDown(button: DesktopButton): Promise<void>;
  mouseUp(button: DesktopButton): Promise<void>;
  /** Moves to (x, y) and clicks `count` times (2 = double click). */
  click(x: number, y: number, button: DesktopButton, count: 1 | 2): Promise<void>;
  /** Wheel notches at (x, y): positive `dy` scrolls down, positive `dx` scrolls right. Counts are whole notches. */
  scroll(x: number, y: number, dx: number, dy: number): Promise<void>;
  typeText(text: string): Promise<void>;
  /** Presses a chord: every key goes down in order and comes up in reverse. Names are Playwright-style (`Control`, `Enter`, `a`). */
  key(keys: string[]): Promise<void>;
  keyDown(key: string): Promise<void>;
  keyUp(key: string): Promise<void>;
  /** Title of the focused window, or an empty string. */
  activeWindowTitle(): Promise<string>;
}

export class DesktopDriverError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DesktopDriverError';
  }
}
