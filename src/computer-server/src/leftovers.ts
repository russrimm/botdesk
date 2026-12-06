/**
 * A supervisor that died abruptly (SIGKILL, an out-of-memory kill) leaves Xvfb, openbox and Chromium behind. They hold the X
 * display and the browser profile, so the next start would fail. At startup every process of this user that carries one
 * of these names and is not ours is a leftover of a dead run and is killed.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

/** `comm` names (at most 15 characters, as the kernel truncates them). */
export const LEFTOVER_NAMES = ['Xvfb', 'openbox', 'x11vnc', 'websockify', 'chrome', 'chrome_crashpad', 'chromium', 'headless_shell'];

export interface LeftoverOptions {
  /** `/proc` or a fake for tests. */
  procDir?: string;
  uid?: number;
  /** Processes that must not be killed (the supervisor itself and its parent chain). */
  keep?: number[];
  names?: string[];
}

export function findLeftoverPids(options: LeftoverOptions = {}): number[] {
  const procDir = options.procDir ?? '/proc';
  const uid = options.uid ?? process.getuid?.() ?? -1;
  const keep = new Set([process.pid, ...(options.keep ?? [])]);
  const names = new Set(options.names ?? LEFTOVER_NAMES);
  const found: number[] = [];
  let entries: string[];
  try {
    entries = readdirSync(procDir);
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (keep.has(pid)) continue;
    try {
      const comm = readFileSync(path.join(procDir, entry, 'comm'), 'utf8').trim();
      if (!names.has(comm)) continue;
      const status = readFileSync(path.join(procDir, entry, 'status'), 'utf8');
      const owner = /^Uid:\s+(\d+)/m.exec(status)?.[1];
      if (owner !== undefined && Number(owner) === uid) found.push(pid);
    } catch {
      /* the process ended while it was being read */
    }
  }
  return found;
}

export function killLeftovers(log: (message: string) => void, options: LeftoverOptions = {}): number {
  const pids = findLeftoverPids(options);
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
  if (pids.length > 0) log(`killed ${pids.length} leftover desktop process(es) of a previous run`);
  return pids.length;
}
