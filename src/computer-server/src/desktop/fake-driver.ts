/**
 * `FakeDesktopDriver`: a scriptable stand-in for an X display, for tests without Linux.
 * It records every call, keeps a tiny text model (typed characters, Enter, Backspace, Tab) and encodes that state into
 * the label of the fake screenshots, so a test can read back "what the screen shows" with `fakeImageLabel(data)`.
 */
import { fakeJpeg, fakePng } from '@botdesk/computer-core/testing';
import { DesktopDriverError } from './driver';
import type { CaptureOptions, DesktopButton, DesktopDriver, DesktopImage } from './driver';

export interface FakeDesktopCall {
  method: string;
  args: unknown[];
}

export interface FakeDesktopOptions {
  width?: number;
  height?: number;
  /** Window title reported by `activeWindowTitle`. */
  title?: string;
  /** Delay before every capture, for streaming tests. */
  captureDelayMs?: number;
}

const MODIFIERS = new Set(['Control', 'Alt', 'Meta']);

export class FakeDesktopDriver implements DesktopDriver {
  readonly name = 'fake';
  readonly calls: FakeDesktopCall[] = [];
  /** Text the fake "application" received through typing and printable keys. */
  typed = '';
  pointer = { x: 0, y: 0 };
  title: string;
  readonly heldButtons = new Set<DesktopButton>();
  readonly heldKeys = new Set<string>();
  clicks = 0;
  captures = 0;

  private readonly width: number;
  private readonly height: number;
  private readonly captureDelayMs: number;
  private readonly failures = new Map<string, Error[]>();

  constructor(options: FakeDesktopOptions = {}) {
    this.width = options.width ?? 1280;
    this.height = options.height ?? 800;
    this.title = options.title ?? 'Fake desktop';
    this.captureDelayMs = options.captureDelayMs ?? 0;
  }

  /** Makes the next call to `method` reject. */
  failNext(method: string, error: Error = new DesktopDriverError(`${method} failed (scripted)`)): this {
    this.failures.set(method, [...(this.failures.get(method) ?? []), error]);
    return this;
  }

  callsTo(method: string): FakeDesktopCall[] {
    return this.calls.filter((call) => call.method === method);
  }

  private record(method: string, ...args: unknown[]): void {
    this.calls.push({ method, args });
    const queue = this.failures.get(method);
    const error = queue?.shift();
    if (queue && queue.length === 0) this.failures.delete(method);
    if (error) throw error;
  }

  async ping(): Promise<void> {
    this.record('ping');
  }

  async displaySize(): Promise<{ width: number; height: number }> {
    this.record('displaySize');
    return { width: this.width, height: this.height };
  }

  async capture(options: CaptureOptions): Promise<DesktopImage> {
    this.record('capture', options);
    if (this.captureDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.captureDelayMs));
    this.captures += 1;
    const label = `desktop|typed=${JSON.stringify(this.typed)}|pointer=${this.pointer.x},${this.pointer.y}|clicks=${this.clicks}|title=${this.title}`;
    return options.format === 'png'
      ? { data: fakePng(label), mime: 'image/png', width: this.width, height: this.height }
      : { data: fakeJpeg(label), mime: 'image/jpeg', width: this.width, height: this.height };
  }

  async moveMouse(x: number, y: number): Promise<void> {
    this.record('moveMouse', x, y);
    this.pointer = { x, y };
  }

  async mouseDown(button: DesktopButton): Promise<void> {
    this.record('mouseDown', button);
    this.heldButtons.add(button);
  }

  async mouseUp(button: DesktopButton): Promise<void> {
    this.record('mouseUp', button);
    this.heldButtons.delete(button);
  }

  async click(x: number, y: number, button: DesktopButton, count: 1 | 2): Promise<void> {
    this.record('click', x, y, button, count);
    this.pointer = { x, y };
    this.clicks += count;
  }

  async scroll(x: number, y: number, dx: number, dy: number): Promise<void> {
    this.record('scroll', x, y, dx, dy);
    this.pointer = { x, y };
  }

  async typeText(text: string): Promise<void> {
    this.record('typeText', text);
    this.typed += text;
  }

  async key(keys: string[]): Promise<void> {
    this.record('key', keys);
    const names = keys.flatMap((key) => (key.length > 1 && key.includes('+') ? key.split('+') : [key]));
    const lower = names.map((n) => n.toLowerCase());
    const hasCommand = names.some((n) => MODIFIERS.has(n) || ['ctrl', 'control', 'alt', 'cmd', 'meta'].includes(n.toLowerCase()));
    if (hasCommand) return;
    const shift = lower.includes('shift');
    for (const name of names) {
      const key = name.toLowerCase();
      if (key === 'shift') continue;
      if (key === 'enter' || key === 'return') this.typed += '\n';
      else if (key === 'backspace') this.typed = this.typed.slice(0, -1);
      else if (key === 'tab') this.typed += '\t';
      else if (key === 'space') this.typed += ' ';
      else if (name.length === 1) this.typed += shift ? name.toUpperCase() : name;
    }
  }

  async keyDown(key: string): Promise<void> {
    this.record('keyDown', key);
    this.heldKeys.add(key);
  }

  async keyUp(key: string): Promise<void> {
    this.record('keyUp', key);
    this.heldKeys.delete(key);
  }

  async activeWindowTitle(): Promise<string> {
    this.record('activeWindowTitle');
    return this.title;
  }
}
