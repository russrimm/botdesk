/** Shared setup for the Windows 365 for Agents tests: a fake service plus a computer wired to it. */
import { Secret } from '@botdesk/shared';
import type { ComputerEvent } from '@botdesk/shared';
import { FakeW365Service } from './fake-server';
import type { FakeW365Options } from './fake-server';
import type { W365GatewayOptions, W365Options } from './types';
import { W365Computer } from './w365-computer';

export const TOKEN = 'fake-w365-bearer-token-0001';
/** Obviously fake credentials of the fake login form. */
export const FAKE_USER = 'alice';
export const FAKE_PASSWORD = 'fake-pw-1-DO-NOT-LEAK';
export const FAKE_SECRET = new Secret(FAKE_PASSWORD);

export interface W365Harness {
  fake: FakeW365Service;
  computer: W365Computer;
  events: ComputerEvent[];
  tokenCalls: { count: number };
  logs: { level: string; message: string; meta?: Record<string, unknown> }[];
  close(): Promise<void>;
}

export async function createW365Harness(
  options: { route?: 'session-api' | 'gateway'; fake?: FakeW365Options; gateway?: Partial<W365GatewayOptions>; computer?: Partial<W365Options> } = {},
): Promise<W365Harness> {
  const fake = await FakeW365Service.start({ token: TOKEN, users: { [FAKE_USER]: FAKE_PASSWORD }, ...options.fake });
  const logs: W365Harness['logs'] = [];
  const tokenCalls = { count: 0 };
  const route: Partial<W365Options> =
    options.route === 'gateway' ? { gateway: { url: fake.gatewayUrl, ...options.gateway } } : { sessionApiBase: fake.sessionApiBase, poolId: fake.poolId };
  const computer = new W365Computer({
    id: 'w365-test',
    ...route,
    getToken: async () => {
      tokenCalls.count += 1;
      return TOKEN;
    },
    retry: { attempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
    settleMs: 0,
    deviceReadyPollMs: 5,
    edgeWarmupPollMs: 1,
    frames: { defaultFps: 50, maxFps: 50 },
    logger: (level, message, meta) => {
      logs.push({ level, message, ...(meta ? { meta } : {}) });
    },
    ...options.computer,
  });
  const events: ComputerEvent[] = [];
  computer.on((event) => events.push(event));
  return {
    fake,
    computer,
    events,
    tokenCalls,
    logs,
    close: async () => {
      await computer.stop().catch(() => undefined);
      await fake.close();
    },
  };
}

/** Polls until `check` returns a truthy value. */
export async function waitFor<T>(check: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 3000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** The `[ref=...]` of the first snapshot line matching `pattern`. */
export function refOf(snapshotText: string, pattern: RegExp): string {
  for (const line of snapshotText.split('\n')) {
    if (pattern.test(line)) {
      const match = /\[ref=([A-Za-z0-9]+)\]/.exec(line);
      if (match?.[1]) return match[1];
    }
  }
  throw new Error(`No snapshot line matches ${String(pattern)}:\n${snapshotText}`);
}
