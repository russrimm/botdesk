/** `XdotoolDriver`: drives a real X display with `xdotool` (input) and ImageMagick/scrot/xwd (capture). */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { imageSize } from '@botdesk/computer-core/remote';
import { DesktopDriverError } from './driver';
import type { CaptureOptions, DesktopButton, DesktopDriver, DesktopImage } from './driver';
import { toXChord, domKeyToX } from './xkeys';

export interface CommandResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
  timedOut: boolean;
}

export interface CommandOptions {
  input?: string | Buffer;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

/** Runs a program without a shell. Injectable so command lines can be unit tested without an X server. */
export type CommandRunner = (file: string, args: string[], options?: CommandOptions) => Promise<CommandResult>;

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

export const spawnRunner: CommandRunner = (file, args, options = {}) =>
  new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], env: options.env ?? process.env, windowsHide: true });
    } catch (error) {
      resolve({ code: -1, stdout: Buffer.alloc(0), stderr: String(error), timedOut: false });
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let timedOut = false;
    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
          }, options.timeoutMs)
        : undefined;
    timer?.unref?.();
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_OUTPUT_BYTES) out.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (err.length < 64) err.push(chunk);
    });
    child.stdin?.on('error', () => undefined);
    const finish = (code: number | null, extra = ''): void => {
      if (timer) clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out), stderr: `${Buffer.concat(err).toString('utf8')}${extra}`.trim(), timedOut });
    };
    child.on('error', (error: NodeJS.ErrnoException) => finish(-1, error.code === 'ENOENT' ? `${file}: command not found` : error.message));
    child.on('close', (code) => finish(code));
    if (options.input !== undefined) child.stdin?.end(options.input);
    else child.stdin?.end();
  });

const X_BUTTON: Record<DesktopButton, string> = { left: '1', middle: '2', right: '3', back: '8', forward: '9' };

export type CaptureTool = 'import' | 'scrot' | 'xwd';

export interface XdotoolDriverOptions {
  /** X display, for example `:99`. Default `$DISPLAY` or `:99`. */
  display?: string;
  runner?: CommandRunner;
  /**
   * `auto` tries scrot, import, xwd in that order and remembers the first that works. Measured on a 1280x800 Xvfb in WSL2:
   * scrot JPEG ~27 ms, ImageMagick `import` JPEG ~70 ms, xwd|convert ~95 ms; PNG: scrot ~70 ms, import ~120 ms.
   * Default `auto`.
   */
  captureTool?: CaptureTool | 'auto';
  /** Milliseconds between typed characters. Default 12. */
  typeDelayMs?: number;
}

const COMMAND_TIMEOUT_MS = 15_000;

export class XdotoolDriver implements DesktopDriver {
  readonly name = 'xdotool';
  private readonly display: string;
  private readonly runner: CommandRunner;
  private readonly typeDelayMs: number;
  private captureTool: CaptureTool | undefined;
  private readonly requestedCapture: CaptureTool | 'auto';
  private cachedSize: { width: number; height: number; at: number } | undefined;

  constructor(options: XdotoolDriverOptions = {}) {
    this.display = options.display ?? process.env.DISPLAY ?? ':99';
    this.runner = options.runner ?? spawnRunner;
    this.typeDelayMs = options.typeDelayMs ?? 12;
    this.requestedCapture = options.captureTool ?? 'auto';
    if (this.requestedCapture !== 'auto') this.captureTool = this.requestedCapture;
  }

  /** The capture tool in use once one worked (for status and benchmarks). */
  get activeCaptureTool(): CaptureTool | undefined {
    return this.captureTool;
  }

  private env(): NodeJS.ProcessEnv {
    return { ...process.env, DISPLAY: this.display };
  }

  private async xdo(args: string[], options: { input?: string; timeoutMs?: number } = {}): Promise<CommandResult> {
    const result = await this.runner('xdotool', args, {
      env: this.env(),
      timeoutMs: options.timeoutMs ?? COMMAND_TIMEOUT_MS,
      ...(options.input === undefined ? {} : { input: options.input }),
    });
    if (result.code !== 0) {
      const reason = result.timedOut ? 'timed out' : result.stderr.split('\n')[0] || `exit ${String(result.code)}`;
      throw new DesktopDriverError(`xdotool ${args[0] ?? ''} failed: ${reason}`);
    }
    return result;
  }

  async ping(): Promise<void> {
    await this.xdo(['getdisplaygeometry']);
  }

  async displaySize(): Promise<{ width: number; height: number }> {
    const now = Date.now();
    if (this.cachedSize && now - this.cachedSize.at < 2000) return this.cachedSize;
    const result = await this.xdo(['getdisplaygeometry']);
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(result.stdout.toString('utf8'));
    if (!match) throw new DesktopDriverError('xdotool getdisplaygeometry returned an unexpected answer.');
    this.cachedSize = { width: Number(match[1]), height: Number(match[2]), at: now };
    return this.cachedSize;
  }

  async capture(options: CaptureOptions): Promise<DesktopImage> {
    const order: CaptureTool[] = this.captureTool ? [this.captureTool] : ['scrot', 'import', 'xwd'];
    let lastError = 'no capture tool is installed (need ImageMagick, scrot or xwd)';
    for (const tool of order) {
      const attempt = await this.captureWith(tool, options);
      if ('data' in attempt) {
        this.captureTool = tool;
        const size = imageSize(attempt.data) ?? (await this.displaySize());
        return { data: attempt.data, mime: options.format === 'png' ? 'image/png' : 'image/jpeg', width: size.width, height: size.height };
      }
      lastError = attempt.error;
      if (this.requestedCapture !== 'auto') break;
    }
    throw new DesktopDriverError(`The screenshot failed: ${lastError}`);
  }

  private async captureWith(tool: CaptureTool, options: CaptureOptions): Promise<{ data: Uint8Array } | { error: string }> {
    const env = this.env();
    const format = options.format === 'png' ? 'png' : 'jpeg';
    const quality = String(Math.min(100, Math.max(1, Math.round(options.quality))));
    if (tool === 'import') {
      const result = await this.runner('import', ['-silent', '-window', 'root', '-quality', quality, `${format}:-`], { env, timeoutMs: 20_000 });
      if (result.code === 0 && result.stdout.length > 0) return { data: new Uint8Array(result.stdout) };
      return { error: `import: ${result.stderr.split('\n')[0] || `exit ${String(result.code)}`}` };
    }
    if (tool === 'scrot') {
      const file = path.join(os.tmpdir(), `botdesk-scrot-${randomBytes(6).toString('hex')}.${format === 'png' ? 'png' : 'jpg'}`);
      try {
        const result = await this.runner('scrot', ['--overwrite', '--quality', quality, file], { env, timeoutMs: 20_000 });
        if (result.code !== 0) return { error: `scrot: ${result.stderr.split('\n')[0] || `exit ${String(result.code)}`}` };
        return { data: new Uint8Array(await readFile(file)) };
      } catch (error) {
        return { error: `scrot: ${error instanceof Error ? error.message : String(error)}` };
      } finally {
        await rm(file, { force: true });
      }
    }
    const dump = await this.runner('xwd', ['-root', '-silent'], { env, timeoutMs: 20_000 });
    if (dump.code !== 0 || dump.stdout.length === 0) return { error: `xwd: ${dump.stderr.split('\n')[0] || `exit ${String(dump.code)}`}` };
    const converted = await this.runner('convert', ['xwd:-', '-quality', quality, `${format}:-`], { env, input: dump.stdout, timeoutMs: 20_000 });
    if (converted.code === 0 && converted.stdout.length > 0) return { data: new Uint8Array(converted.stdout) };
    return { error: `convert: ${converted.stderr.split('\n')[0] || `exit ${String(converted.code)}`}` };
  }

  async moveMouse(x: number, y: number): Promise<void> {
    await this.xdo(['mousemove', String(Math.round(x)), String(Math.round(y))]);
  }

  async mouseDown(button: DesktopButton): Promise<void> {
    await this.xdo(['mousedown', X_BUTTON[button]]);
  }

  async mouseUp(button: DesktopButton): Promise<void> {
    await this.xdo(['mouseup', X_BUTTON[button]]);
  }

  async click(x: number, y: number, button: DesktopButton, count: 1 | 2): Promise<void> {
    const args = ['mousemove', String(Math.round(x)), String(Math.round(y)), 'click'];
    if (count === 2) args.push('--repeat', '2', '--delay', '60');
    args.push(X_BUTTON[button]);
    await this.xdo(args);
  }

  async scroll(x: number, y: number, dx: number, dy: number): Promise<void> {
    const args = ['mousemove', String(Math.round(x)), String(Math.round(y))];
    if (dy !== 0) args.push('click', '--repeat', String(Math.abs(dy)), '--delay', '15', dy > 0 ? '5' : '4');
    if (dx !== 0) args.push('click', '--repeat', String(Math.abs(dx)), '--delay', '15', dx > 0 ? '7' : '6');
    await this.xdo(args);
  }

  async typeText(text: string): Promise<void> {
    // The text goes through stdin: no quoting problems and it never shows up in a process listing.
    await this.xdo(['type', '--delay', String(this.typeDelayMs), '--clearmodifiers', '--file', '-'], {
      input: text,
      timeoutMs: 60_000 + text.length * (this.typeDelayMs + 20),
    });
  }

  async key(keys: string[]): Promise<void> {
    await this.xdo(['key', '--', toXChord(keys)]);
  }

  async keyDown(key: string): Promise<void> {
    await this.xdo(['keydown', '--', domKeyToX(key)]);
  }

  async keyUp(key: string): Promise<void> {
    await this.xdo(['keyup', '--', domKeyToX(key)]);
  }

  async activeWindowTitle(): Promise<string> {
    try {
      const result = await this.runner('xdotool', ['getactivewindow', 'getwindowname'], { env: this.env(), timeoutMs: 5000 });
      return result.code === 0 ? result.stdout.toString('utf8').trim() : '';
    } catch {
      return '';
    }
  }
}
