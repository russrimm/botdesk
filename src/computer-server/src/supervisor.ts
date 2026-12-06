/**
 * Process supervision for the desktop stack (Xvfb, openbox, optional x11vnc and websockify): starts children,
 * forwards their output, restarts crashed ones with exponential backoff, gives up (fatal) when an essential one
 * keeps crashing, and stops everything gracefully (SIGTERM, then SIGKILL).
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

export interface SupervisedChild {
  name: string;
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  /** Restart after an exit. Default true. */
  restart?: boolean;
  /** When this child keeps crashing the supervisor reports a fatal failure. */
  essential?: boolean;
  /** Output lines matching this are dropped (known harmless noise). */
  quiet?: RegExp;
}

export interface SupervisorOptions {
  log: (level: 'info' | 'warn' | 'error', message: string) => void;
  /** Crashes allowed within a minute before the child counts as failed. Default 8. */
  maxRestartsPerMinute?: number;
  /** First restart delay; doubles per consecutive crash. Default 500 ms. */
  backoffMs?: number;
  maxBackoffMs?: number;
  /** Time a child gets to exit after SIGTERM. Default 4000 ms. */
  killTimeoutMs?: number;
  /** Called once when an essential child cannot be kept alive. */
  onFatal?: (name: string) => void;
}

interface Entry {
  spec: SupervisedChild;
  child: ChildProcess | undefined;
  restarts: number[];
  consecutive: number;
  startedAt: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  failed: boolean;
}

export interface ChildStatus {
  name: string;
  pid: number | undefined;
  running: boolean;
  restarts: number;
  failed: boolean;
}

export class Supervisor {
  private readonly entries = new Map<string, Entry>();
  private stopping = false;
  private readonly maxRestartsPerMinute: number;
  private readonly backoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly killTimeoutMs: number;
  private totalRestarts = new Map<string, number>();

  constructor(private readonly options: SupervisorOptions) {
    this.maxRestartsPerMinute = options.maxRestartsPerMinute ?? 8;
    this.backoffMs = options.backoffMs ?? 500;
    this.maxBackoffMs = options.maxBackoffMs ?? 15_000;
    this.killTimeoutMs = options.killTimeoutMs ?? 4000;
  }

  add(spec: SupervisedChild): void {
    if (this.entries.has(spec.name)) throw new Error(`A child named ${spec.name} is already supervised.`);
    const entry: Entry = { spec, child: undefined, restarts: [], consecutive: 0, startedAt: 0, timer: undefined, failed: false };
    this.entries.set(spec.name, entry);
    this.launch(entry);
  }

  list(): ChildStatus[] {
    return [...this.entries.values()].map((e) => ({
      name: e.spec.name,
      pid: e.child?.pid,
      running: e.child !== undefined && e.child.exitCode === null && !e.child.killed,
      restarts: this.totalRestarts.get(e.spec.name) ?? 0,
      failed: e.failed,
    }));
  }

  private launch(entry: Entry): void {
    if (this.stopping) return;
    const { spec } = entry;
    let child: ChildProcess;
    try {
      child = spawn(spec.command, spec.args, { env: spec.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      this.options.log('error', `${spec.name}: cannot start (${error instanceof Error ? error.message : String(error)})`);
      this.onExit(entry, null, null);
      return;
    }
    entry.child = child;
    entry.startedAt = Date.now();
    this.options.log('info', `${spec.name}: started (pid ${child.pid ?? '?'})`);
    this.pipeLines(spec, child);
    child.on('error', (error) => {
      this.options.log('error', `${spec.name}: ${error.message}`);
    });
    child.on('exit', (code, signal) => {
      if (entry.child === child) this.onExit(entry, code, signal);
    });
  }

  private pipeLines(spec: SupervisedChild, child: ChildProcess): void {
    for (const [stream, level] of [
      [child.stdout, 'info'],
      [child.stderr, 'warn'],
    ] as const) {
      let carry = '';
      stream?.on('data', (chunk: Buffer) => {
        carry += chunk.toString('utf8');
        let index = carry.indexOf('\n');
        while (index !== -1) {
          const line = carry.slice(0, index).trimEnd();
          carry = carry.slice(index + 1);
          if (line && !spec.quiet?.test(line)) this.options.log(level, `${spec.name}: ${line}`);
          index = carry.indexOf('\n');
        }
        if (carry.length > 8192) carry = carry.slice(-8192);
      });
    }
  }

  private onExit(entry: Entry, code: number | null, signal: NodeJS.Signals | null): void {
    const { spec } = entry;
    entry.child = undefined;
    if (this.stopping) return;
    this.options.log('warn', `${spec.name}: exited (${signal ?? `code ${String(code)}`})`);
    if (spec.restart === false) return;
    const now = Date.now();
    entry.restarts = entry.restarts.filter((t) => now - t < 60_000);
    entry.restarts.push(now);
    entry.consecutive = now - entry.startedAt > 30_000 ? 1 : entry.consecutive + 1;
    this.totalRestarts.set(spec.name, (this.totalRestarts.get(spec.name) ?? 0) + 1);
    if (entry.restarts.length > this.maxRestartsPerMinute) {
      entry.failed = true;
      this.options.log('error', `${spec.name}: crashed ${entry.restarts.length} times within a minute; giving up`);
      if (spec.essential) this.options.onFatal?.(spec.name);
      return;
    }
    const delay = Math.min(this.maxBackoffMs, this.backoffMs * 2 ** (entry.consecutive - 1));
    this.options.log('info', `${spec.name}: restarting in ${delay} ms`);
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      this.launch(entry);
    }, delay);
    entry.timer.unref?.();
  }

  /**
   * Stops every child: SIGTERM, then SIGKILL after `killTimeoutMs`. Idempotent. Children stop in reverse start order, one
   * after the other, so clients (openbox, x11vnc) leave before the display server they depend on.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    for (const entry of this.entries.values()) if (entry.timer) clearTimeout(entry.timer);
    for (const entry of [...this.entries.values()].reverse()) {
      const child = entry.child;
      if (!child || child.exitCode !== null || child.signalCode !== null) continue;
      await new Promise<void>((resolve) => {
        const kill = setTimeout(() => child.kill('SIGKILL'), this.killTimeoutMs);
        kill.unref?.();
        child.once('exit', () => {
          clearTimeout(kill);
          resolve();
        });
        child.kill('SIGTERM');
      });
    }
  }
}
