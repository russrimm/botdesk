/**
 * Runs `wsl.exe`. Injectable so the provisioner's command construction is testable without WSL.
 *
 * Management commands (`--list`, `--install`, ...) print UTF-16 unless `WSL_UTF8=1` is set; the runner sets it and
 * still decodes UTF-16 defensively. Commands run inside a distro print whatever the Linux program writes (UTF-8).
 */
import { spawn } from 'node:child_process';

export interface WslRunOptions {
  /** Written to the command's stdin, then stdin is closed. */
  input?: Uint8Array | string;
  /** Kills the command after this long (the result has `timedOut: true`). Default: no limit. */
  timeoutMs?: number;
  /** Extra environment for the `wsl.exe` process. Names listed in `WSLENV` reach Linux. */
  env?: Record<string, string>;
  /** Called with each output line while the command runs (install progress). */
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
}

export interface WslRunResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface WslChild {
  readonly pid: number | undefined;
  /** Resolves when the process ended. */
  readonly exited: Promise<{ code: number | null }>;
  kill(): void;
}

export interface WslSpawnOptions {
  env?: Record<string, string>;
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
}

export interface WslRunner {
  /** Runs `wsl.exe <args>` to completion. Never rejects for a non-zero exit code. */
  run(args: string[], options?: WslRunOptions): Promise<WslRunResult>;
  /** Starts `wsl.exe <args>` and keeps it running (a long-lived supervisor keeps the distro awake). */
  spawn(args: string[], options?: WslSpawnOptions): WslChild;
}

export function decodeWslOutput(bytes: Uint8Array): string {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // UTF-16LE text has a NUL after almost every ASCII byte.
  const text = buffer.includes(0) ? buffer.toString('utf16le') : buffer.toString('utf8');
  return text.replace(/^\uFEFF/, '');
}

function splitLines(carry: { text: string }, chunk: string, emit: (line: string) => void): void {
  carry.text += chunk;
  for (;;) {
    const match = /\r\n|\n|\r/.exec(carry.text);
    if (!match) return;
    const line = carry.text.slice(0, match.index);
    carry.text = carry.text.slice(match.index + match[0].length);
    if (line.trim() !== '') emit(line);
  }
}

export class NodeWslRunner implements WslRunner {
  constructor(private readonly executable = 'wsl.exe') {}

  run(args: string[], options: WslRunOptions = {}): Promise<WslRunResult> {
    return new Promise((resolve) => {
      const child = spawn(this.executable, args, {
        windowsHide: true,
        env: { ...process.env, WSL_UTF8: '1', ...(options.env ?? {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      const outCarry = { text: '' };
      const errCarry = { text: '' };
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (options.timeoutMs && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          child.kill();
        }, options.timeoutMs);
        timer.unref?.();
      }
      child.stdout.on('data', (chunk: Buffer) => {
        out.push(chunk);
        if (options.onLine) splitLines(outCarry, decodeWslOutput(chunk), (line) => options.onLine?.(line, 'stdout'));
      });
      child.stderr.on('data', (chunk: Buffer) => {
        err.push(chunk);
        if (options.onLine) splitLines(errCarry, decodeWslOutput(chunk), (line) => options.onLine?.(line, 'stderr'));
      });
      child.stdin.on('error', () => undefined); // the command may exit before reading all of its input
      const finish = (code: number): void => {
        if (timer) clearTimeout(timer);
        resolve({
          code,
          stdout: decodeWslOutput(Buffer.concat(out)),
          stderr: decodeWslOutput(Buffer.concat(err)),
          timedOut,
        });
      };
      child.on('error', (error) => {
        err.push(Buffer.from(String(error.message)));
        finish(-1);
      });
      child.on('close', (code) => finish(code ?? -1));
      if (options.input !== undefined) child.stdin.end(options.input);
      else child.stdin.end();
    });
  }

  spawn(args: string[], options: WslSpawnOptions = {}): WslChild {
    const child = spawn(this.executable, args, {
      windowsHide: true,
      env: { ...process.env, WSL_UTF8: '1', ...(options.env ?? {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outCarry = { text: '' };
    const errCarry = { text: '' };
    child.stdout.on('data', (chunk: Buffer) => {
      if (options.onLine) splitLines(outCarry, decodeWslOutput(chunk), (line) => options.onLine?.(line, 'stdout'));
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (options.onLine) splitLines(errCarry, decodeWslOutput(chunk), (line) => options.onLine?.(line, 'stderr'));
    });
    const exited = new Promise<{ code: number | null }>((resolve) => {
      child.on('error', () => resolve({ code: -1 }));
      child.on('close', (code) => resolve({ code }));
    });
    return {
      pid: child.pid,
      exited,
      kill: () => {
        child.kill();
      },
    };
  }
}
