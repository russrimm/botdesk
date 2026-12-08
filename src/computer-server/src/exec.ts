/**
 * `exec`: runs a shell command inside the computer as the unprivileged user (the server itself runs as `bot`),
 * in the workspace, with a timeout, output caps and an environment allow-list. The server's own environment
 * (COMPUTER_TOKEN, cloud settings) is never passed on.
 */
import { spawn } from 'node:child_process';
import { constants as fsConstants, accessSync, statSync } from 'node:fs';
import { BotdeskError } from '@botdesk/shared';
import type { ExecOptions, ExecResult } from '@botdesk/shared';
import type { WorkspaceFs } from '@botdesk/computer-core/local';

export interface ExecRunnerOptions {
  fs: WorkspaceFs;
  defaultTimeoutMs?: number;
  maxTimeoutMs?: number;
  /** Per stream. Default 1 MiB. */
  maxOutputBytes?: number;
  maxConcurrent?: number;
  /** Server environment the allow-list is applied to. Default `process.env`. */
  baseEnv?: NodeJS.ProcessEnv;
  envAllowList?: string[];
}

export const DEFAULT_ENV_ALLOW_LIST = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TERM',
  'TZ',
  'TMPDIR',
  'DISPLAY',
  'PLAYWRIGHT_BROWSERS_PATH',
  // Node programs (node, npm) ignore the system certificate store; the image points this at it (TLS-intercepting egress proxies).
  'NODE_EXTRA_CA_CERTS',
  // Windows (tests): without these cmd.exe cannot start programs
  'SystemRoot',
  'ComSpec',
  'PATHEXT',
  'TEMP',
  'TMP',
];

/** Variables callers may not set: they change how programs load code, or belong to the server. */
const BLOCKED_ENV = /^(LD_.*|DYLD_.*|BASH_ENV|ENV|SHELLOPTS|BASHOPTS|PS4|PROMPT_COMMAND|IFS|PATH|NODE_OPTIONS|COMPUTER_.*|PORT)$/i;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => undefined);
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

function hasBash(): boolean {
  if (process.platform === 'win32') return false;
  try {
    accessSync('/bin/bash', fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export class ExecRunner {
  private readonly fs: WorkspaceFs;
  private readonly defaultTimeoutMs: number;
  private readonly maxTimeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly maxConcurrent: number;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly allowList: Set<string>;
  private running = 0;
  private readonly bash = hasBash();

  constructor(options: ExecRunnerOptions) {
    this.fs = options.fs;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.maxTimeoutMs = options.maxTimeoutMs ?? 10 * 60_000;
    this.maxOutputBytes = options.maxOutputBytes ?? 1024 * 1024;
    this.maxConcurrent = options.maxConcurrent ?? 4;
    this.baseEnv = options.baseEnv ?? process.env;
    this.allowList = new Set((options.envAllowList ?? DEFAULT_ENV_ALLOW_LIST).map((name) => (process.platform === 'win32' ? name.toUpperCase() : name)));
  }

  /** The environment a command starts with: allow-listed server variables plus the caller's safe additions. */
  buildEnv(extra: Record<string, string> | undefined): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(this.baseEnv)) {
      if (value !== undefined && this.allowList.has(process.platform === 'win32' ? name.toUpperCase() : name)) env[name] = value;
    }
    for (const [name, value] of Object.entries(extra ?? {})) {
      if (!ENV_NAME.test(name)) throw new BotdeskError('bad_request', `"${name}" is not a valid environment variable name.`, 400);
      if (BLOCKED_ENV.test(name)) throw new BotdeskError('forbidden', `The environment variable ${name} cannot be set.`, 403);
      env[name] = value;
    }
    return env;
  }

  async run(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    if (typeof command !== 'string' || command.trim() === '') throw new BotdeskError('bad_request', 'A command is required.', 400);
    // Reserve the slot before the first await so concurrent callers cannot slip past the limit together.
    if (this.running >= this.maxConcurrent) {
      throw new BotdeskError('rate_limited', `At most ${this.maxConcurrent} commands can run at the same time.`, 429);
    }
    this.running += 1;
    try {
      await this.fs.init();
      const cwd = options.cwd ? this.fs.resolve(options.cwd) : this.fs.root;
      try {
        if (!statSync(cwd).isDirectory()) throw new Error('not a directory');
      } catch {
        throw new BotdeskError('bad_request', `The working directory "${options.cwd ?? '.'}" does not exist inside the workspace.`, 400);
      }
      const env = this.buildEnv(options.env);
      const timeoutMs = Math.min(this.maxTimeoutMs, Math.max(1, Math.round(options.timeoutMs ?? this.defaultTimeoutMs)));
      return await this.spawnAndCollect(command, cwd, env, timeoutMs);
    } finally {
      this.running -= 1;
    }
  }

  private spawnAndCollect(command: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<ExecResult> {
    return new Promise<ExecResult>((resolve) => {
      const child =
        process.platform === 'win32'
          ? spawn(command, { cwd, env, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
          : spawn(this.bash ? '/bin/bash' : '/bin/sh', ['-c', command], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let outBytes = 0;
      let errBytes = 0;
      let truncated = false;
      let timedOut = false;
      const collect = (target: Buffer[], chunk: Buffer, used: number): number => {
        if (used >= this.maxOutputBytes) {
          truncated = true;
          return used;
        }
        const room = this.maxOutputBytes - used;
        if (chunk.length > room) {
          target.push(chunk.subarray(0, room));
          truncated = true;
          return this.maxOutputBytes;
        }
        target.push(chunk);
        return used + chunk.length;
      };
      child.stdout?.on('data', (chunk: Buffer) => {
        outBytes = collect(out, chunk, outBytes);
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        errBytes = collect(err, chunk, errBytes);
      });
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child.pid);
      }, timeoutMs);
      timer.unref?.();
      const finish = (exitCode: number, extraStderr = ''): void => {
        clearTimeout(timer);
        const note = truncated ? `\n[output truncated at ${this.maxOutputBytes} bytes per stream]` : '';
        resolve({
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: `${Buffer.concat(err).toString('utf8')}${extraStderr}${note}`,
          exitCode,
          timedOut,
        });
      };
      child.on('error', (error) => finish(127, `\n${error.message}`));
      const exitCodeOf = (code: number | null, signal: NodeJS.Signals | null): number => {
        if (timedOut) return 124;
        if (code !== null) return code;
        return signal ? 128 + (signalNumber(signal) ?? 0) : 1;
      };
      let settled = false;
      const settle = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (settled) return;
        settled = true;
        finish(exitCodeOf(code, signal));
      };
      // A background process that inherited the pipes keeps "close" from firing; "exit" plus a short grace is enough.
      child.on('exit', (code, signal) => {
        const grace = setTimeout(() => settle(code, signal), 250);
        grace.unref?.();
      });
      child.on('close', (code, signal) => settle(code, signal));
    });
  }
}

function signalNumber(signal: NodeJS.Signals): number | undefined {
  const table: Partial<Record<NodeJS.Signals, number>> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGABRT: 6, SIGKILL: 9, SIGSEGV: 11, SIGPIPE: 13, SIGTERM: 15 };
  return table[signal];
}
