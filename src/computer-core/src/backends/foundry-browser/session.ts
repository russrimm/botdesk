/** What the per-feature modules (semantic actions, secret fill, extract) may do with one browser session. */
import type { TabInfo } from './results';
import type { ToolResult } from './types';

export interface SessionCallOptions {
  /** Observations may be repeated after ambiguous failures; actions may not. */
  idempotent?: boolean;
  timeoutMs?: number;
}

/**
 * One browser session (one screen). Calls are serialized by the owner, so implementations of the feature modules never
 * issue concurrent calls. `call` adds `browserSessionId`.
 */
export interface BrowserSession {
  readonly screenId: string;
  call(tool: string, args?: Record<string, unknown>, options?: SessionCallOptions): Promise<ToolResult>;
  /**
   * Runs one Hub-authored function from `page-functions.ts` and returns its parsed value. NEVER pass caller-supplied code.
   * `target` is a snapshot ref or selector; the function then receives that element.
   */
  evaluate(source: string, target?: string): Promise<unknown>;
  /** The last known address, without a round trip. */
  cachedLocation(): { url: string; title: string };
  /** A fresh read of the active tab's address (updates the cache). */
  readLocation(): Promise<{ url: string; title: string }>;
  setLocation(url: string | undefined, title: string | undefined): void;
  listTabs(): Promise<TabInfo[] | undefined>;
}

/** A refusal with a message that is safe to show to a model (validation, policy). */
export class ActionRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ActionRejected';
  }
}
