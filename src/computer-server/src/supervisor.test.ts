import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findLeftoverPids } from './leftovers';
import { Supervisor } from './supervisor';
import type { SupervisorOptions } from './supervisor';
import { makeTempDir, removeDir, waitFor } from './test-support';

const node = process.execPath;

function setup(overrides: Partial<SupervisorOptions> = {}): { supervisor: Supervisor; lines: string[]; fatal: string[] } {
  const lines: string[] = [];
  const fatal: string[] = [];
  const supervisor = new Supervisor({
    log: (level, message) => lines.push(`${level}: ${message}`),
    backoffMs: 10,
    maxBackoffMs: 40,
    killTimeoutMs: 1500,
    onFatal: (name) => fatal.push(name),
    ...overrides,
  });
  return { supervisor, lines, fatal };
}

describe('Supervisor', () => {
  it('starts children, forwards their output and stops them gracefully', async () => {
    const { supervisor, lines } = setup();
    supervisor.add({ name: 'worker', command: node, args: ['-e', "console.log('hello from worker'); console.error('warning text'); setInterval(() => {}, 1000)"] });
    await waitFor(() => lines.some((l) => l.includes('worker: hello from worker')) && lines.some((l) => l.includes('worker: warning text')), 5000, 'child output on both streams');
    expect(lines).toContain('warn: worker: warning text');
    expect(supervisor.list()[0]).toMatchObject({ name: 'worker', running: true, failed: false });
    await supervisor.stop();
    expect(supervisor.list()[0]?.running).toBe(false);
    await supervisor.stop(); // idempotent
  });

  it('restarts a crashed child with backoff', async () => {
    const { supervisor, lines } = setup({ maxRestartsPerMinute: 50 });
    supervisor.add({ name: 'flaky', command: node, args: ['-e', "console.log('boot'); process.exit(1)"] });
    await waitFor(() => lines.filter((l) => l.includes('flaky: boot')).length >= 3, 8000, 'three starts');
    expect(lines.some((l) => l.includes('flaky: restarting in'))).toBe(true);
    expect(supervisor.list()[0]?.restarts).toBeGreaterThanOrEqual(2);
    await supervisor.stop();
  });

  it('gives up on a child that keeps crashing and reports an essential one as fatal', async () => {
    const { supervisor, lines, fatal } = setup({ maxRestartsPerMinute: 3 });
    supervisor.add({ name: 'doomed', command: node, args: ['-e', 'process.exit(2)'], essential: true });
    supervisor.add({ name: 'optional', command: node, args: ['-e', 'process.exit(2)'] });
    await waitFor(() => fatal.length > 0, 8000, 'the fatal callback');
    expect(fatal).toEqual(['doomed']);
    await waitFor(() => supervisor.list().every((c) => c.failed), 8000, 'both children to be given up');
    expect(lines.some((l) => l.includes('doomed: crashed') && l.includes('giving up'))).toBe(true);
    expect(fatal).toEqual(['doomed']);
    await supervisor.stop();
  });

  it('does not restart children marked restart: false and filters quiet lines', async () => {
    const { supervisor, lines } = setup();
    supervisor.add({ name: 'once', command: node, args: ['-e', "console.log('noise: skip me'); console.log('real line')"], restart: false, quiet: /^noise:/ });
    await waitFor(() => lines.some((l) => l.includes('once: exited')), 5000, 'exit');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(lines.filter((l) => l.includes('once: started'))).toHaveLength(1);
    expect(lines.some((l) => l.includes('real line'))).toBe(true);
    expect(lines.some((l) => l.includes('skip me'))).toBe(false);
    await supervisor.stop();
  });

  it('survives a command that cannot be started', async () => {
    const { supervisor, lines } = setup({ maxRestartsPerMinute: 2 });
    supervisor.add({ name: 'ghost', command: 'definitely-not-installed-xyz', args: [] });
    await waitFor(() => lines.some((l) => l.includes('ghost:') && /ENOENT|cannot start|exited/.test(l)), 5000, 'a start failure');
    await supervisor.stop();
  });

  it('refuses two children with the same name', () => {
    const { supervisor } = setup();
    supervisor.add({ name: 'dup', command: node, args: ['-e', 'setTimeout(() => {}, 200)'], restart: false });
    expect(() => supervisor.add({ name: 'dup', command: node, args: [] })).toThrow('already supervised');
    return supervisor.stop();
  });
});

describe('findLeftoverPids', () => {
  let proc: string;
  beforeEach(async () => {
    proc = await makeTempDir('proc-');
  });
  afterEach(async () => {
    await removeDir(proc);
  });

  async function fakeProcess(pid: number, comm: string, uid: number): Promise<void> {
    const dir = path.join(proc, String(pid));
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'comm'), `${comm}\n`);
    await writeFile(path.join(dir, 'status'), `Name:\t${comm}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
  }

  it('finds desktop processes of this user that are not ours', async () => {
    await fakeProcess(101, 'Xvfb', 10001);
    await fakeProcess(102, 'openbox', 10001);
    await fakeProcess(103, 'chrome', 10001);
    await fakeProcess(104, 'chrome', 0); // another user's browser
    await fakeProcess(105, 'bash', 10001); // not a desktop process
    await fakeProcess(106, 'Xvfb', 10001);
    await mkdir(path.join(proc, 'self'));
    expect(findLeftoverPids({ procDir: proc, uid: 10001, keep: [106] }).sort()).toEqual([101, 102, 103]);
    expect(findLeftoverPids({ procDir: proc, uid: 0 })).toEqual([104]);
    expect(findLeftoverPids({ procDir: path.join(proc, 'missing'), uid: 1 })).toEqual([]);
  });
});
