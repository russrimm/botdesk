import type { DeniedAction, UsageTotals } from '../types';
import type { ModelUsage } from '../model/types';
import { detectInjection } from '../util/patterns';

/** Mutable facts about one run that Auto Review, tools and the result need. */
export class RunState {
  /** The human's own words: the only authoritative instructions. */
  readonly userInstructions: string[];
  /** Names (never contents) of outside sources read during the run. */
  readonly untrustedSources = new Set<string>();
  readonly injectionReasons = new Set<string>();
  readonly denied: DeniedAction[] = [];
  readonly deniedKeys = new Set<string>();
  readonly usage: UsageTotals = { modelCalls: 0, inputTokens: 0, outputTokens: 0 };
  readonly toolSummaries: string[] = [];
  toolCalls = 0;
  /** Set by `ask_user`: the question the run ends with. */
  question: string | undefined;
  /** Per-run counters for rate-limiting chatty tools (messages to bots, notifications). */
  readonly #counters = new Map<string, number>();

  /** Increment and return the counter `name`. */
  bump(name: string): number {
    const next = (this.#counters.get(name) ?? 0) + 1;
    this.#counters.set(name, next);
    return next;
  }

  constructor(userInstructions: string[]) {
    this.userInstructions = userInstructions;
  }

  get untrustedSeen(): boolean {
    return this.untrustedSources.size > 0;
  }

  get injectionSuspected(): boolean {
    return this.injectionReasons.size > 0;
  }

  /** Record that outside content was read and scan it for instruction-like text. Returns the reasons found in this text. */
  noteUntrusted(source: string, text: string): string[] {
    this.untrustedSources.add(source);
    const reasons = detectInjection(text);
    for (const r of reasons) this.injectionReasons.add(r);
    return reasons;
  }

  addUsage(usage: ModelUsage | undefined): void {
    this.usage.modelCalls += 1;
    this.usage.inputTokens += usage?.input_tokens ?? 0;
    this.usage.outputTokens += usage?.output_tokens ?? 0;
  }
}
