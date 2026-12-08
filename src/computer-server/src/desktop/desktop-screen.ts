/**
 * The single `desktop` screen: the whole X display, for applications that are not in the browser.
 * Pixel mode only (no DOM, no semantic snapshot, no secret fill), exclusive (one seat), driven through a `DesktopDriver`.
 * Semantics mirror the browser screens of `LocalChromiumComputer`: actions are applied in order and stop at the first
 * failure, a screen controlled by the human refuses the agent, failures never throw.
 */
import { BotdeskError } from '@botdesk/shared';
import type {
  ActResult,
  ComputerAction,
  ComputerEvent,
  Frame,
  HumanInputEvent,
  MouseButton,
  ScreenController,
  ScreenInfo,
  ScreenshotOptions,
  Unsubscribe,
} from '@botdesk/shared';
import { isModifierKey, normalizeKeys } from '@botdesk/computer-core/local';
import type { DesktopButton, DesktopDriver } from './driver';

export const HUMAN_CONTROL_ERROR = 'screen_controlled_by_human';
const MAX_WAIT_MS = 15_000;
const MAX_TYPE_CHARS = 5_000;
const MAX_SCROLL_NOTCHES = 40;
/** Pixels per wheel notch when converting the pixel deltas of the `scroll` action. */
const PIXELS_PER_NOTCH = 100;
const DRAG_STEPS_PER_SEGMENT = 4;

const MUTATING = new Set<ComputerAction['type']>(['click', 'double_click', 'drag', 'scroll', 'type', 'keypress']);

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** A failure with a message that is safe and useful to show to a model. */
class DesktopActionError extends Error {}

function mapButton(button: MouseButton | undefined): DesktopButton {
  switch (button) {
    case 'right':
    case 'middle':
    case 'back':
    case 'forward':
      return button;
    default:
      return 'left';
  }
}

function notches(pixels: number): number {
  if (!Number.isFinite(pixels) || pixels === 0) return 0;
  return Math.sign(pixels) * clamp(Math.ceil(Math.abs(pixels) / PIXELS_PER_NOTCH), 1, MAX_SCROLL_NOTCHES);
}

export interface DesktopScreenOptions {
  id: string;
  driver: DesktopDriver;
  botId?: string;
  label?: string;
  /** Pause after a mutating action so the application can repaint before the next screenshot. Default 150 ms. */
  settleMs?: number;
  emit?: (event: ComputerEvent) => void;
}

interface FrameSubscriber {
  onFrame: (frame: Frame) => void;
  intervalMs: number;
  quality: number;
  lastEmitAt: number;
}

export class DesktopScreen {
  readonly id: string;
  readonly botId: string | undefined;
  readonly label: string;

  private readonly driver: DesktopDriver;
  private readonly settleMs: number;
  private controller: ScreenController = 'idle';
  private queue: Promise<void> = Promise.resolve();
  private seq = 0;
  private closed = false;
  private readonly subscribers = new Set<FrameSubscriber>();
  private feedRunning = false;
  private lastFeedBytes: Uint8Array | undefined;
  private lastFeedAt = 0;

  constructor(options: DesktopScreenOptions) {
    this.id = options.id;
    this.driver = options.driver;
    this.botId = options.botId;
    this.label = options.label ?? 'Desktop';
    this.settleMs = options.settleMs ?? 150;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  async info(): Promise<ScreenInfo> {
    const { width, height } = await this.driver.displaySize();
    const info: ScreenInfo = {
      id: this.id,
      label: this.label,
      kind: 'desktop',
      width,
      height,
      title: await this.driver.activeWindowTitle(),
      controller: this.controller,
    };
    if (this.botId !== undefined) info.botId = this.botId;
    return info;
  }

  async pageInfo(): Promise<{ url: string; title: string }> {
    return { url: '', title: await this.driver.activeWindowTitle() };
  }

  getController(): ScreenController {
    return this.controller;
  }

  setController(controller: ScreenController): void {
    if (controller !== 'agent' && controller !== 'human' && controller !== 'idle') {
      throw new BotdeskError('bad_request', `Unknown controller "${String(controller)}".`, 400);
    }
    this.controller = controller;
  }

  // -------------------------------------------------------------------------------------------------------------
  // pixels
  // -------------------------------------------------------------------------------------------------------------

  async screenshot(options: ScreenshotOptions = {}): Promise<Frame> {
    const format = options.format ?? 'png';
    try {
      const image = await this.driver.capture({ format, quality: clamp(Math.round(options.quality ?? 80), 1, 100) });
      return {
        screenId: this.id,
        mime: image.mime,
        data: image.data,
        width: image.width,
        height: image.height,
        ts: Date.now(),
        seq: ++this.seq,
      };
    } catch (error) {
      throw new BotdeskError('computer_unavailable', `The screenshot failed: ${describe(error)}`, 503);
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async act(actions: ComputerAction[]): Promise<ActResult> {
    if (this.closed) return { ok: false, error: 'screen_not_found' };
    if (!Array.isArray(actions)) return { ok: false, error: 'actions must be an array' };
    return this.enqueue(async () => {
      let size: { width: number; height: number };
      try {
        size = await this.driver.displaySize();
      } catch (error) {
        return { ok: false, failedIndex: 0, error: describe(error) };
      }
      for (let index = 0; index < actions.length; index++) {
        const action = actions[index];
        if (this.controller === 'human') {
          return { ok: false, failedIndex: index, error: HUMAN_CONTROL_ERROR, ...(await this.location()) };
        }
        try {
          if (!action || typeof action !== 'object') throw new DesktopActionError('The action is empty.');
          await this.perform(action, size);
          if (MUTATING.has(action.type) && this.settleMs > 0) await sleep(this.settleMs);
        } catch (error) {
          return { ok: false, failedIndex: index, error: describe(error), ...(await this.location()) };
        }
      }
      return { ok: true, ...(await this.location()) };
    });
  }

  private async location(): Promise<{ title?: string }> {
    const title = await this.driver.activeWindowTitle().catch(() => '');
    return title ? { title } : {};
  }

  private point(p: { x: number; y: number }, size: { width: number; height: number }): { x: number; y: number } {
    if (typeof p?.x !== 'number' || typeof p?.y !== 'number' || !Number.isFinite(p.x) || !Number.isFinite(p.y)) {
      throw new DesktopActionError('Coordinates must be finite numbers.');
    }
    if (p.x < 0 || p.y < 0 || p.x > size.width || p.y > size.height) {
      throw new DesktopActionError(`The point (${Math.round(p.x)}, ${Math.round(p.y)}) is outside the ${size.width}x${size.height} screen.`);
    }
    return { x: Math.min(p.x, size.width - 1), y: Math.min(p.y, size.height - 1) };
  }

  private async perform(action: ComputerAction, size: { width: number; height: number }): Promise<void> {
    switch (action.type) {
      case 'screenshot':
        return;
      case 'wait':
        await sleep(clamp(Number.isFinite(action.ms) ? (action.ms as number) : 1000, 0, MAX_WAIT_MS));
        return;
      case 'move': {
        const p = this.point(action, size);
        await this.driver.moveMouse(p.x, p.y);
        return;
      }
      case 'click':
      case 'double_click': {
        const p = this.point(action, size);
        await this.withHeldKeys(action.keys, () => this.driver.click(p.x, p.y, mapButton(action.button), action.type === 'double_click' ? 2 : 1));
        return;
      }
      case 'drag': {
        if (!Array.isArray(action.path) || action.path.length < 2) throw new DesktopActionError('A drag needs a path of at least two points.');
        const points = action.path.map((p) => this.point(p, size));
        const [first, ...rest] = points;
        if (!first) return;
        await this.driver.moveMouse(first.x, first.y);
        await this.driver.mouseDown('left');
        try {
          let from = first;
          for (const to of rest) {
            for (let step = 1; step <= DRAG_STEPS_PER_SEGMENT; step++) {
              const t = step / DRAG_STEPS_PER_SEGMENT;
              await this.driver.moveMouse(from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
            }
            from = to;
          }
        } finally {
          await this.driver.mouseUp('left');
        }
        return;
      }
      case 'scroll': {
        const p = this.point(action, size);
        if (!Number.isFinite(action.scrollX) || !Number.isFinite(action.scrollY)) throw new DesktopActionError('Scroll distances must be finite numbers.');
        await this.driver.scroll(p.x, p.y, notches(action.scrollX), notches(action.scrollY));
        return;
      }
      case 'type': {
        if (typeof action.text !== 'string') throw new DesktopActionError('The text to type must be a string.');
        if (action.text.length > MAX_TYPE_CHARS) throw new DesktopActionError(`Type at most ${MAX_TYPE_CHARS} characters per action.`);
        if (action.text.length > 0) await this.driver.typeText(action.text.replace(/\r\n?/g, '\n'));
        return;
      }
      case 'keypress': {
        if (!Array.isArray(action.keys) || action.keys.length === 0 || action.keys.some((k) => typeof k !== 'string' || k === '')) {
          throw new DesktopActionError('A keypress needs at least one key.');
        }
        await this.driver.key(action.keys);
        return;
      }
      default:
        throw new DesktopActionError(`Unsupported action type "${String((action as { type?: unknown }).type)}".`);
    }
  }

  private async withHeldKeys(keys: string[] | undefined, run: () => Promise<void>): Promise<void> {
    const held: string[] = [];
    try {
      for (const key of normalizeKeys(keys ?? []).filter(isModifierKey)) {
        await this.driver.keyDown(key);
        held.push(key);
      }
      await run();
    } finally {
      for (const key of held.reverse()) await this.driver.keyUp(key).catch(() => undefined);
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // human take-over
  // -------------------------------------------------------------------------------------------------------------

  async handleInput(event: HumanInputEvent): Promise<void> {
    if (this.closed || this.controller !== 'human') return;
    await this.enqueue(async () => {
      if (this.controller !== 'human') return;
      try {
        await this.applyInput(event);
      } catch {
        /* input to a display that is busy or gone is dropped */
      }
    });
  }

  private async applyInput(event: HumanInputEvent): Promise<void> {
    switch (event.type) {
      case 'mouse': {
        if (!Number.isFinite(event.x) || !Number.isFinite(event.y)) return;
        const button = mapButton(event.button);
        switch (event.action) {
          case 'move':
            await this.driver.moveMouse(event.x, event.y);
            return;
          case 'down':
            await this.driver.moveMouse(event.x, event.y);
            await this.driver.mouseDown(button);
            return;
          case 'up':
            await this.driver.moveMouse(event.x, event.y);
            await this.driver.mouseUp(button);
            return;
          case 'click':
            await this.driver.click(event.x, event.y, button, 1);
            return;
          case 'dblclick':
            await this.driver.click(event.x, event.y, button, 2);
            return;
          case 'contextmenu':
            await this.driver.click(event.x, event.y, 'right', 1);
            return;
          case 'wheel':
            await this.driver.scroll(event.x, event.y, notches(event.deltaX ?? 0), notches(event.deltaY ?? 0));
            return;
        }
        return;
      }
      case 'key':
        if (event.action === 'down') await this.driver.keyDown(event.key);
        else if (event.action === 'up') await this.driver.keyUp(event.key);
        else await this.driver.key([...(event.modifiers ?? []), event.key]);
        return;
      case 'text':
        if (typeof event.text === 'string' && event.text.length > 0) await this.driver.typeText(event.text.slice(0, MAX_TYPE_CHARS));
        return;
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // live view: one capture loop shared by all viewers (the display has no push mechanism)
  // -------------------------------------------------------------------------------------------------------------

  get isStreaming(): boolean {
    return this.subscribers.size > 0;
  }

  subscribeFrames(onFrame: (frame: Frame) => void, options: { fps?: number; quality?: number } = {}): Unsubscribe {
    const subscriber: FrameSubscriber = {
      onFrame,
      intervalMs: 1000 / clamp(Math.round(options.fps ?? 4), 1, 15),
      quality: clamp(Math.round(options.quality ?? 60), 1, 100),
      lastEmitAt: 0,
    };
    this.subscribers.add(subscriber);
    this.lastFeedBytes = undefined; // the newcomer gets a frame right away
    void this.runFeed();
    return () => {
      this.subscribers.delete(subscriber);
    };
  }

  private async runFeed(): Promise<void> {
    if (this.feedRunning) return;
    this.feedRunning = true;
    try {
      while (this.subscribers.size > 0 && !this.closed) {
        const started = Date.now();
        const fastest = Math.min(...[...this.subscribers].map((s) => s.intervalMs));
        const quality = Math.max(...[...this.subscribers].map((s) => s.quality));
        try {
          const frame = await this.screenshot({ format: 'jpeg', quality });
          const unchanged = this.lastFeedBytes !== undefined && Buffer.compare(this.lastFeedBytes, frame.data) === 0;
          // An unchanged display is re-sent only occasionally so a viewer that joined late still catches up.
          if (!unchanged || Date.now() - this.lastFeedAt > 2000) {
            this.lastFeedBytes = frame.data;
            this.lastFeedAt = Date.now();
            const now = Date.now();
            for (const subscriber of [...this.subscribers]) {
              if (now - subscriber.lastEmitAt + 5 < subscriber.intervalMs) continue;
              subscriber.lastEmitAt = now;
              try {
                subscriber.onFrame(frame);
              } catch {
                /* a faulty viewer must not break the others */
              }
            }
          }
        } catch {
          /* the display is busy or restarting; try again on the next tick */
        }
        const wait = fastest - (Date.now() - started);
        await sleep(Math.max(wait, 20));
      }
    } finally {
      this.feedRunning = false;
    }
  }

  async dispose(): Promise<void> {
    this.closed = true;
    this.subscribers.clear();
  }
}

function describe(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const first = (raw.split('\n')[0] ?? '').trim() || 'The action failed.';
  return first.length > 300 ? `${first.slice(0, 299)}…` : first;
}
