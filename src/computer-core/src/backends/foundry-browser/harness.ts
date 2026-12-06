/** Shared setup for the Playwright Workspaces tests: a fake server plus a computer wired to it. */
import { Secret } from '@botdesk/shared';
import type { ComputerEvent } from '@botdesk/shared';
import { FoundryBrowserComputer } from './foundry-browser-computer';
import { FakePlaywrightWorkspaces } from './fake-server';
import type { FakeWorkspaceOptions } from './fake-server';
import type { FoundryBrowserOptions } from './types';

export const API_KEY = 'fake-workspace-access-token-0001';
export const STORE_ID = 'store-test-0001';
/** Obviously fake credentials of the fake login form and secret store. */
export const FAKE_USER = 'alice';
export const FAKE_PASSWORD = 'fake-pw-1-DO-NOT-LEAK';

export interface FoundryHarness {
  fake: FakePlaywrightWorkspaces;
  computer: FoundryBrowserComputer;
  events: ComputerEvent[];
  logs: { level: string; message: string; meta?: Record<string, unknown> }[];
  close(): Promise<void>;
}

export async function createFoundryHarness(
  options: { fake?: FakeWorkspaceOptions; computer?: Partial<FoundryBrowserOptions> } = {},
): Promise<FoundryHarness> {
  const fake = await FakePlaywrightWorkspaces.start({
    apiKey: API_KEY,
    secretStores: { [STORE_ID]: { 'acme.test': { 'acme-username': FAKE_USER, 'acme-password': FAKE_PASSWORD } } },
    users: { [FAKE_USER]: FAKE_PASSWORD },
    ...options.fake,
  });
  const logs: FoundryHarness['logs'] = [];
  const computer = new FoundryBrowserComputer({
    id: 'foundry-test',
    workspaceId: 'ws-test-0001',
    region: 'eastus',
    endpoint: fake.endpoint,
    auth: { kind: 'token', token: new Secret(API_KEY) },
    secretStoreId: STORE_ID,
    retry: { attempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
    // No DNS in tests: every host resolves to a public documentation address.
    networkPolicyOptions: { resolve: async () => ['93.184.216.34'] },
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
