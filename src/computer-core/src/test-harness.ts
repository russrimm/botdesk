/** Shared setup for the integration tests: a demo site, a real headless Chromium computer, per-test data dirs. */
import { demoHostResolverRule, startDemoSite } from '@botdesk/demo-site';
import type { DemoSite } from '@botdesk/demo-site';
import { LocalChromiumComputer } from './local-chromium';
import type { LocalChromiumOptions } from './local-chromium';
import { makeTempDir, removeDir } from './test-support';

export interface Harness {
  site: DemoSite;
  computer: LocalChromiumComputer;
  dataDir: string;
  /** Origin of the demo site under a host name that Chromium maps to it, e.g. `origin('acme.test')`. */
  origin(hostname?: string): string;
  close(): Promise<void>;
}

export async function createHarness(
  options: Partial<LocalChromiumOptions> & { site?: DemoSite } = {},
): Promise<Harness> {
  const site = options.site ?? (await startDemoSite());
  const dataDir = options.dataDir ?? (await makeTempDir('lc-'));
  const { site: _ignored, ...rest } = options;
  void _ignored;
  const computer = new LocalChromiumComputer({
    id: 'test-computer',
    dataDir,
    allowPrivateHosts: ['127.0.0.1', '*.test'],
    ...rest,
    launchArgs: [demoHostResolverRule(), ...(rest.launchArgs ?? [])],
  });
  return {
    site,
    computer,
    dataDir,
    origin: (hostname = 'acme.test') => site.url(hostname),
    close: async () => {
      await computer.stop().catch(() => undefined);
      if (!options.site) await site.close().catch(() => undefined);
      if (!options.dataDir) await removeDir(dataDir);
    },
  };
}

/** Polls until `check` returns a truthy value (or throws a timeout error). */
export async function waitFor<T>(check: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 5000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Width and height from a PNG header. */
export function pngSize(data: Uint8Array): { width: number; height: number } {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** The `[ref=...]` of the first snapshot line matching `pattern`, e.g. `refOf(text, /textbox "Username"/)`. */
export function refOf(snapshotText: string, pattern: RegExp): string {
  for (const line of snapshotText.split('\n')) {
    if (pattern.test(line)) {
      const match = /\[ref=([A-Za-z0-9]+)\]/.exec(line);
      if (match?.[1]) return match[1];
    }
  }
  throw new Error(`No snapshot line matches ${String(pattern)}:\n${snapshotText}`);
}

/** Records everything a code block writes to console and the process streams. */
export async function captureOutput<T>(run: () => Promise<T>): Promise<{ result: T; output: string }> {
  const chunks: string[] = [];
  const originals = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug,
    stdout: process.stdout.write.bind(process.stdout),
    stderr: process.stderr.write.bind(process.stderr),
  };
  const record = (...args: unknown[]): void => {
    chunks.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  console.log = record;
  console.info = record;
  console.warn = record;
  console.error = record;
  console.debug = record;
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const result = await run();
    return { result, output: chunks.join('\n') };
  } finally {
    console.log = originals.log;
    console.info = originals.info;
    console.warn = originals.warn;
    console.error = originals.error;
    console.debug = originals.debug;
    process.stdout.write = originals.stdout;
    process.stderr.write = originals.stderr;
  }
}
